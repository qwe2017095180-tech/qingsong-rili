// Read-only OCR for the independent WXWork conversation windows the user selected.
// No desktop capture, input, clipboard, network or image files.
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;

using Windows.Media.Ocr;
using Windows.Globalization;
using Windows.Graphics.Imaging;

class WecomReader {
    struct Rect {public int x,y,r,b;}
    delegate bool Callback(IntPtr w,IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(Callback cb,IntPtr data);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w,out int pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr w,StringBuilder name,int count);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr w,StringBuilder name,int count);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr w);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr w,out Rect r);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr w,IntPtr dc,int flags);
    [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr w);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
    static string Title(IntPtr w) {
        var title=new StringBuilder(512);
        GetWindowText(w,title,title.Capacity);
        return title.ToString();
    }
    static string Kind(IntPtr w) {
        var name=new StringBuilder(256);
        GetClassName(w,name,name.Capacity);
        return name.ToString();
    }
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint rights,bool inherit,int pid);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr process,uint flags,StringBuilder path,ref int length);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern bool ProcessIdToSessionId(int id,out int session);
    static string failure="identity";
    static bool IsWecom(int id) {
        try {
                int own,other;
                failure="session";
                if(!ProcessIdToSessionId(id,out other) || !ProcessIdToSessionId(Process.GetCurrentProcess().Id,out own) || own!=other)return false;
                failure="access";
                var handle=OpenProcess(0x1000,false,id); // PROCESS_QUERY_LIMITED_INFORMATION
                if(handle==IntPtr.Zero)return false;
                try {
                    var path=new StringBuilder(2048);
                    int len=path.Capacity;
                    failure="identity";
                    return QueryFullProcessImageName(handle,0,path,ref len) &&
                        String.Equals(System.IO.Path.GetFileName(path.ToString()),"WXWork.exe",StringComparison.OrdinalIgnoreCase);
                } finally {CloseHandle(handle);}
        } catch {return false;}
    }
    static OcrEngine engine;
    // Find the horizontal divider above the composer / service menu. Fail closed
    // when the current layout has no recognizable boundary (never read a draft).
    static int BodyEnd(Bitmap b,double dpi,int top) {
        int step=Math.Max(1,(int)dpi);
        for(int y=b.Height-(int)(27*dpi);y>top+(int)(42*dpi);y--) {
            int hits=0;
            for(int i=1;i<=12;i++){
                int x=b.Width*i/13;
                var pixel=b.GetPixel(x,y);
                if(pixel.R>=135 && pixel.R<=239 && b.GetPixel(x,y-2*step).R-pixel.R>=6 &&
                   b.GetPixel(x,y+2*step).R-pixel.R>=6) hits++;
            }
            if(hits>=10) return y;
        }
        return 0;
    }
    static object Read(IntPtr w,string title,int processId) {
        Rect r;
        int pid;
        GetWindowThreadProcessId(w,out pid);
        if(pid!=processId || Kind(w)!="WwStandaloneConversationWnd" || !GetClientRect(w,out r) || Title(w)!=title || r.r<200 || r.b<200 || r.r>6000 || r.b>4000) return new {error="window"};
        double dpi=GetDpiForWindow(w)/96.0;
        if(dpi<1) dpi=1;
        using(var full=new Bitmap(r.r,r.b,PixelFormat.Format32bppRgb)) {
            using(var dc=Graphics.FromImage(full)) {
                var h=dc.GetHdc();
                try { if(!PrintWindow(w,h,3))return new {error="render"}; }
                finally {dc.ReleaseHdc(h);}
            }
            if(Title(w)!=title) return new {error="changed"};
            int top=(int)Math.Round(70*dpi);
            int bottom=BodyEnd(full,dpi,top);
            if(bottom<=top)return new {error="layout"};
            double scale=Math.Min(2.5/dpi,(double)OcrEngine.MaxImageDimension/Math.Max(r.r,r.b));
            int width=(int)(r.r*scale),height=(int)((bottom-top)*scale);
            if(width<240||height<150) return new {error="size"};
            using(var image=new Bitmap(width,height,PixelFormat.Format32bppRgb)){
                using(var g=Graphics.FromImage(image)){
                    g.InterpolationMode=System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                    g.DrawImage(full,new Rectangle(0,0,width,height),new Rectangle(0,top,r.r,bottom-top),GraphicsUnit.Pixel);
                }
                var bits=image.LockBits(new Rectangle(0,0,width,height),ImageLockMode.ReadOnly,PixelFormat.Format32bppRgb);
                byte[] buf=new byte[bits.Stride*height];
                try {Marshal.Copy(bits.Scan0,buf,0,buf.Length);} finally {image.UnlockBits(bits);}
                using(var writer=new Windows.Storage.Streams.DataWriter()){
                writer.WriteBytes(buf);
                using(var bmp=SoftwareBitmap.CreateCopyFromBuffer(writer.DetachBuffer(),BitmapPixelFormat.Bgra8,width,height,BitmapAlphaMode.Ignore)){
                    var task=engine.RecognizeAsync(bmp);
                    while(task.Status==Windows.Foundation.AsyncStatus.Started) System.Threading.Thread.Sleep(15);
                    var result=task.GetResults();
                    double k=scale*dpi;
                    var lines=result.Lines.Where(line=>line.Words.Count>0).Select(line=>new {
                        x=(int)(line.Words.Min(a=>a.BoundingRect.X)/k),
                        y=(int)(line.Words.Min(a=>a.BoundingRect.Y)/k),
                        w=(int)((line.Words.Max(a=>a.BoundingRect.Right)-line.Words.Min(a=>a.BoundingRect.X))/k),
                        t=line.Text
                    }).ToArray();
                    return new {kind=Kind(w),min=IsIconic(w),menu=(r.b-bottom)/dpi<65,width=(int)(width/k),height=(int)(height/k),lines};
                }
                }
            }
        }
    }
    static int Main() {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        Console.OutputEncoding=new UTF8Encoding(false);
        Console.InputEncoding=new UTF8Encoding(false);
        var json=new JavaScriptSerializer();
        var targets=json.Deserialize<string[]>(Console.In.ReadToEnd());
        var windows=new Dictionary<string,List<IntPtr>>();
        var unverified=new Dictionary<string,string>();
        bool foundClient=false;
        EnumWindows((w,l)=>{
            string kind=Kind(w);
            if(kind=="WeWorkWindow" || kind=="WwStandaloneConversationWnd")foundClient=true;
            if(!IsWindowVisible(w) || kind!="WwStandaloneConversationWnd")return true;
            var t=Title(w);
            if(t.Length==0 || !targets.Contains(t))return true;
            int pid;
            GetWindowThreadProcessId(w,out pid);
            if(!IsWecom(pid)){unverified[t]=failure;return true;}
            if(!windows.ContainsKey(t)) windows[t]=new List<IntPtr>();
            windows[t].Add(w);
            return true;
        },IntPtr.Zero);
        engine=OcrEngine.TryCreateFromLanguage(new Language("zh-Hans-CN"));
        if(engine==null)return 3;
        var data=new List<object>();
        foreach(string t in targets){
            if(unverified.ContainsKey(t))data.Add(new {error=unverified[t]});
            else if(!windows.ContainsKey(t))data.Add(new {error=foundClient?"closed":"desktop"});
            else if(windows[t].Count!=1)data.Add(new {error="duplicate"});
            else{
                var w=windows[t][0];
                int pid;
                GetWindowThreadProcessId(w,out pid);
                try {data.Add(IsWecom(pid)?Read(w,t,pid):new {error="closed"});}
                catch(Exception ex) {data.Add(new {error="capture",diagnostic=ex.GetType().Name+"-"+ex.HResult.ToString("X8")});}
            }
        }
        Console.Write(json.Serialize(data));
        return 0;
    }
}
