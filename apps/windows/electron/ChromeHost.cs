using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

// One helper owns exactly one dedicated, nonce-titled Chrome window.
class ChromeHost {
    delegate bool Visit(IntPtr hwnd, IntPtr param);
    [DllImport("user32")] static extern bool EnumWindows(Visit callback, IntPtr param);
    [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int length);
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32")] static extern IntPtr SetParent(IntPtr child, IntPtr parent);
    [DllImport("user32")] static extern IntPtr GetParent(IntPtr child);
    [DllImport("user32")] static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32")] static extern int GetWindowLong(IntPtr hwnd, int index);
    [DllImport("user32")] static extern int SetWindowLong(IntPtr hwnd, int index, int value);
    [DllImport("user32")] static extern bool ShowWindow(IntPtr hwnd, int command);
    [DllImport("user32")] static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
    [DllImport("user32")] static extern bool PostMessage(IntPtr hwnd, int msg, IntPtr w, IntPtr l);
    [DllImport("user32")] static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32")] static extern IntPtr GetWindowDpiAwarenessContext(IntPtr hwnd);
    [DllImport("user32")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32")] static extern int GetAwarenessFromDpiAwarenessContext(IntPtr context);

    static int Main(string[] args) {
        IntPtr parent = new IntPtr(long.Parse(args[0])), child = IntPtr.Zero;
        int originalPid = 0;
        try {
            for (int i=0; i<160 && child==IntPtr.Zero && IsWindow(parent); i++) {
                EnumWindows(delegate(IntPtr h, IntPtr _) {
                    var title = new StringBuilder(512);
                    GetWindowText(h,title,title.Capacity);
                    if (!title.ToString().StartsWith(args[1]+" - ", StringComparison.Ordinal)) return true;
                    int pid; GetWindowThreadProcessId(h,out pid);
                    using(var process=Process.GetProcessById(pid)) {
                        if (!String.Equals(process.MainModule.FileName,args[2],StringComparison.OrdinalIgnoreCase)) return true;
                    }
                    child=h; originalPid=pid; return false;
                },IntPtr.Zero);
                if (child==IntPtr.Zero) Thread.Sleep(75);
            }
            if (child==IntPtr.Zero) return 2;
            var context=GetWindowDpiAwarenessContext(parent);
            if(GetAwarenessFromDpiAwarenessContext(context)!=GetAwarenessFromDpiAwarenessContext(GetWindowDpiAwarenessContext(child))) return 3;
            SetThreadDpiAwarenessContext(context);
            ShowWindow(child,0);
            SetWindowLong(child,-16,(GetWindowLong(child,-16) & ~unchecked((int)0x80CF0000))|0x40000000);
            SetParent(child,parent);
            if(GetParent(child)!=parent) return 4;
            Console.WriteLine("ready");
            bool hidden=true;
            Task<string> next=Task.Factory.StartNew<string>(Console.ReadLine);
            while(IsWindow(child) && GetParent(child)==parent) {
                if(!next.Wait(200)) continue;
                string line=next.Result;
                if(line==null) break;
                next=Task.Factory.StartNew<string>(Console.ReadLine);
                if(line=="close") break;
                if(line=="hide"){ShowWindow(child,0);hidden=true;continue;}
                var parts=line.Split(' ');
                if(parts.Length!=4) continue;
                double scale=GetDpiForWindow(parent)/96.0;
                var r=Array.ConvertAll(parts,s=>(int)Math.Round(int.Parse(s)*scale));
                SetWindowPos(child,IntPtr.Zero,r[0],r[1],r[2],r[3],0x70);
                if(hidden){PostMessage(child,6,new IntPtr(1),IntPtr.Zero);hidden=false;}
            }
            return 0;
        } finally {
            int pid;
            if(child!=IntPtr.Zero && IsWindow(child) && GetWindowThreadProcessId(child,out pid)!=0 && pid==originalPid)
                PostMessage(child,0x10,IntPtr.Zero,IntPtr.Zero);
        }
    }
}


