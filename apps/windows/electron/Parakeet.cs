using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using Windows.AI.MachineLearning;

class Parakeet {
    [ComImport, Guid("52f547ef-5b03-49b5-82d6-565f1ee0dd49"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ITensorNative { void GetBuffer(out IntPtr address,out uint capacity); }
    static float[] ReadTensor(TensorFloat tensor) {
        var view=tensor.GetAsVectorView();
        var native=(object)tensor as ITensorNative;
        if(native==null)return view.ToArray();
        IntPtr data;uint bytes;
        native.GetBuffer(out data,out bytes);
        int count=view.Count;
        if(data==IntPtr.Zero||bytes/4<count)return view.ToArray();
        var values=new float[count];
        Marshal.Copy(data,values,0,count);
        GC.KeepAlive(tensor);
        return values;
    }
    const int Rate=16000, Blank=8192;
    static readonly string dir=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
        "com.pais.handy","models","parakeet-tdt-0.6b-v3-int8");
    static void Emit(string type,string text){
        Console.WriteLine(type+"\t"+Convert.ToBase64String(Encoding.UTF8.GetBytes(text)));
    }
    [StructLayout(LayoutKind.Sequential,Pack=2)] struct Format {
        public ushort format,channels; public uint rate,bytes; public ushort alignment,bits,extra;
    }
    [StructLayout(LayoutKind.Sequential)] struct Header {
        public IntPtr data; public int length,recorded; public IntPtr user;
        public uint flags,loops; public IntPtr next,reserved;
    }
    [DllImport("winmm.dll")]static extern uint waveInOpen(out IntPtr h,uint id,ref Format fmt,IntPtr callback,IntPtr instance,uint flags);
    [DllImport("winmm.dll")]static extern uint waveInPrepareHeader(IntPtr h,IntPtr header,int size);
    [DllImport("winmm.dll")]static extern uint waveInAddBuffer(IntPtr h,IntPtr header,int size);
    [DllImport("winmm.dll")]static extern uint waveInStart(IntPtr h);
    [DllImport("winmm.dll")]static extern uint waveInReset(IntPtr h);
    [DllImport("winmm.dll")]static extern uint waveInUnprepareHeader(IntPtr h,IntPtr header,int size);
    [DllImport("winmm.dll")]static extern uint waveInClose(IntPtr h);
    static short[] Record(){
        var fmt=new Format{format=1,channels=1,rate=Rate,bytes=Rate*2,alignment=2,bits=16};
        IntPtr mic;
        if(waveInOpen(out mic,uint.MaxValue,ref fmt,IntPtr.Zero,IntPtr.Zero,0)!=0)throw new Exception("Microphone unavailable");
        int size=Marshal.SizeOf(typeof(Header));
        var data=Marshal.AllocHGlobal(Rate*120);
        var header=Marshal.AllocHGlobal(size);
        try{
            Marshal.StructureToPtr(new Header{data=data,length=Rate*120},header,false);
            if(waveInPrepareHeader(mic,header,size)!=0||waveInAddBuffer(mic,header,size)!=0||waveInStart(mic)!=0)
                throw new Exception("Could not record");
            Emit("ready","");
            Task.Run(()=>Console.ReadLine()).Wait(60000);
            waveInReset(mic);
            var h=(Header)Marshal.PtrToStructure(header,typeof(Header));
            var pcm=new short[h.recorded/2];
            Marshal.Copy(data,pcm,0,pcm.Length);
            return pcm;
        }finally{
            waveInReset(mic); waveInUnprepareHeader(mic,header,size); waveInClose(mic);
            Marshal.FreeHGlobal(data); Marshal.FreeHGlobal(header);
        }
    }
    static LearningModelSession Load(string name){
        return new LearningModelSession(LearningModel.LoadFromFilePath(Path.Combine(dir,name+".onnx")),
            new LearningModelDevice(LearningModelDeviceKind.Cpu));
    }
    static LearningModelEvaluationResult Run(LearningModelSession session,params object[] inputs){
        var binding=new LearningModelBinding(session);
        for(int i=0;i<inputs.Length;i++)binding.Bind(session.Model.InputFeatures[i].Name,inputs[i]);
        return session.Evaluate(binding,"");
    }
    static TensorFloat Floats(float[] data,params long[] shape){return TensorFloat.CreateFromArray(shape,data);}
    static int Peak(float[] logits,int from,int to){
        int best=from;
        for(int i=from+1;i<to;i++)if(logits[i]>logits[best])best=i;
        return best-from;
    }
    static string Decode(short[] pcm,LearningModelSession[] models){
        if(pcm.Length<Rate/5||!pcm.Any(x=>Math.Abs((int)x)>64))return "";
        var words=new string[Blank+1];
        foreach(var line in File.ReadLines(Path.Combine(dir,"vocab.txt"),Encoding.UTF8)){
            int split=line.LastIndexOf(' ');
            if(split>0)words[int.Parse(line.Substring(split+1))]=line.Substring(0,split);
        }
        var text=new StringBuilder();
        for(int start=0;start<pcm.Length;start+=Rate*30){
            var samples=pcm.Skip(start).Take(Rate*30).Select(x=>x/32768f).ToArray();
            if(samples.Length<Rate/5)break;
            var features=Run(models[0],Floats(samples,1,samples.Length),TensorInt64Bit.CreateFromArray(new long[]{1},new long[]{samples.Length}));
            var encoded=Run(models[1],features.Outputs["features"],features.Outputs["features_lens"]);
            var tensor=(TensorFloat)encoded.Outputs["outputs"];
            int width=(int)tensor.Shape[2];
            int frames=(int)((TensorInt64Bit)encoded.Outputs["encoded_lengths"]).GetAsVectorView()[0];
            var vector=ReadTensor(tensor);
            var frame=new float[1024];
            var h=Floats(new float[1280],2,1,640);
            var c=Floats(new float[1280],2,1,640);
            int last=Blank,stuck=0;
            for(int t=0;t<frames;){
                for(int i=0;i<1024;i++)frame[i]=vector[i*width+t];
                var decoded=Run(models[2],Floats(frame,1,1024,1),
                    TensorInt32Bit.CreateFromArray(new long[]{1,1},new int[]{last}),
                    TensorInt32Bit.CreateFromArray(new long[]{1},new int[]{1}),h,c);
                var scores=ReadTensor((TensorFloat)decoded.Outputs["outputs"]);
                int next=Peak(scores,0,Blank+1),step=Peak(scores,Blank+1,scores.Length);
                if(next!=Blank){
                    last=next;
                    h=(TensorFloat)decoded.Outputs["output_states_1"];c=(TensorFloat)decoded.Outputs["output_states_2"];
                    var token=words[next];
                    if(token!=null&&!token.StartsWith("<"))text.Append(token.Replace('\u2581',' '));
                }
                if(step==0&&(next==Blank||++stuck>=5))step=1;
                if(step>0){stuck=0;t+=step;}
            }
            Emit("partial",text.ToString().Trim());
        }
        return text.ToString().Trim();
    }
    static int Main(string[] args){
        try{
            var models=Task.Run(()=>new[]{Load("nemo128"),Load("encoder-model.int8"),Load("decoder_joint-model.int8")});
            short[] pcm;
            if(args.Length==2&&args[0]=="--pcm"){
                var data=File.ReadAllBytes(args[1]);pcm=new short[data.Length/2];
                Buffer.BlockCopy(data,0,pcm,0,pcm.Length*2);
            }else if(args.Length==0)pcm=Record();
            else return 2;
            Emit("final",Decode(pcm,models.Result));return 0;
        }catch(Exception e){
            if(args.Length>0)Console.Error.WriteLine(e.GetBaseException().Message);
            Emit("error","Local recognition could not start. Check the microphone and Handy model.");return 1;
        }
    }
}
