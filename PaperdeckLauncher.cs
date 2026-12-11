using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

internal static class PaperdeckLauncher
{
    private static int Port = 42720;
    private static string Address { get { return "http://localhost:" + Port + "/"; } }
    private static string LocalAddress { get { return "http://127.0.0.1:" + Port + "/"; } }

    private static string OfferPdf(string filePath)
    {
        var file = new FileInfo(filePath);
        if (!file.Exists || !file.Extension.Equals(".pdf", StringComparison.OrdinalIgnoreCase) ||
            file.Length == 0 || file.Length > 50 * 1024 * 1024)
            throw new Exception("50MB 이하의 PDF 파일을 선택하세요.");

        var request = (HttpWebRequest)WebRequest.Create(LocalAddress + "api/open-pdf");
        request.Proxy = null;
        request.Timeout = 15000;
        request.ReadWriteTimeout = 15000;
        request.Method = "POST";
        request.ContentType = "application/pdf";
        request.ContentLength = file.Length;
        request.AllowWriteStreamBuffering = false;
        request.Headers["X-Paperdeck-Launcher"] = "1";
        request.Headers["X-Paperdeck-File-Name"] = Uri.EscapeDataString(file.Name);
        using (var source = file.OpenRead())
        using (var destination = request.GetRequestStream())
            source.CopyTo(destination);
        using (var response = request.GetResponse())
        using (var reader = new StreamReader(response.GetResponseStream()))
        {
            string token = reader.ReadToEnd();
            if (!Regex.IsMatch(token, "^[a-f0-9]{48}$")) throw new Exception("PDF 전달에 실패했습니다.");
            return Address + "#open=" + token;
        }
    }

    private enum ServerStatus { Offline, Ready, OtherVersion, PortInUse }

    private static readonly Regex VersionField = new Regex(@"""version""\s*:\s*""([0-9A-Za-z.-]+)""");

    private static ServerStatus CheckServer(string expectedVersion)
    {
        try
        {
            var request = (HttpWebRequest)WebRequest.Create(LocalAddress + "api/health");
            request.Proxy = null;
            request.Timeout = 1500;
            request.ReadWriteTimeout = 1500;
            using (var response = (HttpWebResponse)request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream()))
            {
                var body = new char[8192];
                string status = new string(body, 0, reader.ReadBlock(body, 0, body.Length));
                if (!status.Contains("\"launcherHandoff\":true")) return ServerStatus.PortInUse;
                return VersionField.Match(status).Groups[1].Value == expectedVersion ?
                    ServerStatus.Ready : ServerStatus.OtherVersion;
            }
        }
        catch (WebException)
        {
            foreach (var endpoint in IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners())
                if (endpoint.Port == Port) return ServerStatus.PortInUse;
            return ServerStatus.Offline;
        }
    }

    private static void StopBundledServer(string folder)
    {
        string executable = Path.GetFullPath(Path.Combine(folder, "node.exe"));
        if (!File.Exists(executable)) return;
        foreach (var process in Process.GetProcessesByName("node"))
        {
            using (process)
            {
                string path;
                try { path = process.MainModule.FileName; }
                catch (System.ComponentModel.Win32Exception) { continue; }
                catch (InvalidOperationException) { continue; }
                if (!string.Equals(path, executable, StringComparison.OrdinalIgnoreCase)) continue;
                try
                {
                    process.Kill();
                    if (!process.WaitForExit(5000))
                        throw new IOException("Paperdeck 서버가 종료되지 않았습니다.");
                }
                catch (InvalidOperationException) { /* The server already exited. */ }
            }
        }
    }

    private static string FindNode()
    {
        string bundled = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "node.exe");
        if (File.Exists(bundled)) return bundled;
        foreach (string dir in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))
        {
            try
            {
                string node = Path.Combine(dir.Trim().Trim('"'), "node.exe");
                if (File.Exists(node)) return node;
            }
            catch { }
        }
        return null;
    }

    [STAThread]
    private static int Main(string[] args)
    {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        string script = Path.Combine(root, "launcher.mjs");
        string node = FindNode();
        bool checkOnly = args.Length == 1 && args[0] == "--check";
        bool startOnly = args.Length == 1 && args[0] == "--start-only";
        bool stopOnly = args.Length == 1 && args[0] == "--stop-installed";
        try
        {
            if (stopOnly)
            {
                StopBundledServer(root);
                return 0;
            }
            var version = VersionField.Match(File.ReadAllText(Path.Combine(root, "package.json")));
            if (!version.Success) throw new IOException("설치 버전을 확인할 수 없습니다.");
            string expectedVersion = version.Groups[1].Value;
            var status = CheckServer(expectedVersion);
            // Do not stop an older reader or send the new document to that instance.
            if (status != ServerStatus.Ready)
            {
                Port = 42721;
                var alternate = CheckServer(expectedVersion);
                if (alternate == ServerStatus.Ready || status != ServerStatus.Offline) status = alternate;
                else Port = 42720;
            }
            if (checkOnly) return File.Exists(script) && node != null && status == ServerStatus.Ready ? 0 : 1;
            if (status == ServerStatus.OtherVersion)
                throw new IOException("이전 Paperdeck 서버를 종료한 뒤 새 버전을 실행하세요.");
            if (status == ServerStatus.PortInUse)
                throw new IOException("다른 프로그램이 Paperdeck의 42720, 42721 포트를 사용 중입니다.");
            if (status == ServerStatus.Offline)
            {
                if (!File.Exists(script)) throw new IOException("Paperdeck 설치 파일을 다시 실행하세요.");
                if (node == null) throw new IOException("Paperdeck 실행 환경이 없습니다. 다시 설치하세요.");
                var start = new ProcessStartInfo(node, "\"" + script + "\"");
                start.WorkingDirectory = root;
                start.EnvironmentVariables["PORT"] = Port.ToString();
                start.EnvironmentVariables.Remove("PAPERDECK_MODEL_CONFIG");
                start.EnvironmentVariables["PAPERDECK_TRANSLATION_PAIR"] = "en-ko";
                start.UseShellExecute = false;
                start.CreateNoWindow = true;
                using (Process child = Process.Start(start))
                {
                    for (int i = 0; i < 40; i++)
                    {
                        if (CheckServer(expectedVersion) == ServerStatus.Ready) break;
                        if (child.HasExited) break;
                        Thread.Sleep(500);
                    }
                    if (CheckServer(expectedVersion) != ServerStatus.Ready)
                        throw new IOException("Paperdeck 서버를 시작하지 못했습니다. 다른 Paperdeck 창이 열려 있는지 확인하세요.");
                }
            }
            if (startOnly) return 0;
            string address = args.Length == 0 ? Address : OfferPdf(args[0]);
            Process.Start(new ProcessStartInfo(address) { UseShellExecute = true });
            return 0;
        }
        catch (Exception error)
        {
            if (checkOnly || startOnly || stopOnly) Console.Error.WriteLine(error.Message);
            else MessageBox.Show(error.Message, "Paperdeck 실행 오류", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
