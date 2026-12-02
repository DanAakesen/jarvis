using System;
using System.Globalization;
using System.Linq;
using System.Speech.Recognition;
using System.Text;
using System.Threading;

internal static class Dictation {
    private static readonly object OutputLock = new object();
    private static string confirmed = "";
    private static string pending = "";

    private static void Publish(string kind, string text) {
        Console.WriteLine(kind + "\t" + Convert.ToBase64String(Encoding.UTF8.GetBytes(text)));
        Console.Out.Flush();
    }
    private static string Append(string prefix, string suffix) {
        string joined = (prefix + " " + suffix).Trim();
        return joined.Length > 4000 ? joined.Substring(0, 4000) : joined;
    }
    private static int Main(string[] args) {
        try {
            var installed = SpeechRecognitionEngine.InstalledRecognizers();
            if (args.Length == 1 && args[0] == "--check") {
                foreach (var r in installed) Console.WriteLine(r.Culture.Name);
                return installed.Count > 0 ? 0 : 2;
            }
            var recognizer = args.Length == 1
                ? installed.FirstOrDefault(r => r.Culture.Name.Equals(args[0], StringComparison.OrdinalIgnoreCase))
                : installed.FirstOrDefault(r => r.Culture.Equals(CultureInfo.CurrentUICulture)) ?? installed.FirstOrDefault();
            if (recognizer == null) throw new InvalidOperationException("Install a Windows speech language in Settings to use dictation.");
            using (var engine = new SpeechRecognitionEngine(recognizer))
            using (var ended = new ManualResetEvent(false)) {
                engine.LoadGrammar(new DictationGrammar());
                engine.SpeechHypothesized += (s,e) => { lock (OutputLock) { pending=e.Result.Text; Publish("partial",Append(confirmed,pending)); } };
                engine.SpeechRecognized += (s,e) => { lock (OutputLock) { confirmed=Append(confirmed,e.Result.Text); pending=""; Publish("partial",confirmed); } };
                engine.RecognizeCompleted += (s,e) => ended.Set();
                engine.SetInputToDefaultAudioDevice();
                engine.RecognizeAsync(RecognizeMode.Multiple);
                Publish("ready","");
                var command = Console.ReadLine();
                if (command == "finish") {
                    engine.RecognizeAsyncStop();
                    ended.WaitOne(TimeSpan.FromSeconds(4));
                    lock (OutputLock) { Publish("final",Append(confirmed,pending)); }
                } else {
                    engine.RecognizeAsyncCancel();
                    ended.WaitOne(TimeSpan.FromSeconds(2));
                }
            }
            return 0;
        } catch (Exception e) {
            Publish("error",e.GetBaseException().Message);
            return 1;
        }
    }
}
