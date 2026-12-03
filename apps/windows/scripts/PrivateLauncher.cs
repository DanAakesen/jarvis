using System;
using System.IO;
using System.Diagnostics;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Windows.Forms;

class PrivateLauncher {
    static string Hash(Stream s) {
        using(var hash=SHA256.Create())return BitConverter.ToString(hash.ComputeHash(s)).Replace("-","");
    }
    static string Install(string home) {
        var feed=Path.Combine(home,"Updates");
        var manifest=File.ReadAllLines(Path.Combine(feed,"current.txt"));
        if(manifest.Length!=2 || !Regex.IsMatch(manifest[0],"^[0-9A-F]{64}$"))throw new Exception("Invalid update manifest.");
        using(var rsa=new RSACryptoServiceProvider()){
            rsa.FromXmlString("__PUBLIC_KEY__");
            if(!rsa.VerifyData(Encoding.ASCII.GetBytes("Jarvis.Windows.v1/"+manifest[0]),CryptoConfig.MapNameToOID("SHA256"),Convert.FromBase64String(manifest[1])))
                throw new Exception("This update was not signed by the Jarvis publisher for this PC.");
        }
        var target=Path.Combine(home,"release-"+manifest[0].Substring(0,24));
        if(!Directory.Exists(target)){
            var staging=Path.Combine(home,"stage-"+Guid.NewGuid().ToString("N"));
            var archive=Path.Combine(feed,manifest[0]+".zip");
            using(var stream=File.OpenRead(archive)){
                if(Hash(stream)!=manifest[0])throw new Exception("Damaged Jarvis update.");
                ZipFile.ExtractToDirectory(archive,staging);
            }
            if(!File.Exists(Path.Combine(staging,"Jarvis.exe")) || !File.Exists(Path.Combine(staging,"resources","app.asar")))
                throw new Exception("Incomplete update.");
            Directory.Move(staging,target);
        }
        return target;
    }
    [STAThread]
    static int Main(string[] args){
        bool setup=args.Length==1&&args[0]=="--install-only";
        try {
            var home=AppDomain.CurrentDomain.BaseDirectory;
            string target;
            using(var mutex=new System.Threading.Mutex(false,"Local\\JarvisWindowsUpdate")){
                if(!mutex.WaitOne(TimeSpan.FromMinutes(3)))throw new Exception("An update is still running.");
                try{target=Install(home);}finally{mutex.ReleaseMutex();}
            }
            if(!setup)Process.Start(new ProcessStartInfo(Path.Combine(target,"Jarvis.exe")){WorkingDirectory=target});
            return 0;
        }catch(Exception e){
            if(!setup)MessageBox.Show(e.Message,"Jarvis update");
            return 1;
        }
    }
}
