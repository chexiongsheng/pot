using System;
using System.Text;
using UnityEngine;
using UnityEngine.Scripting;

namespace Pot
{
    /// <summary>
    /// JS 宿主回调（JS 侧见 runtime/src/unity.ts）。只用字符串、数字、布尔跨语言。
    /// </summary>
    [Preserve]
    public static class PotHost
    {
        /// <summary>JS 日志钩子：devtools 通过它把日志（保留级别）转发给 Dev Server</summary>
        public static Action<string, string> LogHook;

        /// <summary>开发通道发送钩子：devtools 设置后，JS 的 host.send 才有效</summary>
        public static Action<string> SendHook;

        /// <summary>当前线程是否正在输出 JS 日志（devtools 据此避免 Unity 日志回调重复转发）</summary>
        [ThreadStatic] public static bool InJsLog;

        [Preserve]
        public static void Log(string level, string text)
        {
            if (LogHook != null)
            {
                try { LogHook(level, text); } catch (Exception) { }
            }
            InJsLog = true;
            try
            {
                switch (level)
                {
                    case "error": Debug.LogError("[js] " + text); break;
                    case "warn": Debug.LogWarning("[js] " + text); break;
                    default: Debug.Log("[js] " + text); break;
                }
            }
            finally
            {
                InJsLog = false;
            }
        }

        /// <summary>请求 GC：在本帧 JS 调用结束后执行（不在 JS 调用栈内触发）</summary>
        [Preserve]
        public static void RequestGC()
        {
            PotRuntime.gcRequested = true;
        }

        [Preserve]
        public static void Send(string message)
        {
            if (SendHook != null) SendHook(message);
        }

        [Preserve]
        public static void OnBooted(bool ok, string error)
        {
            var runtime = PotRuntime.Instance;
            if (runtime != null) runtime.HandleBooted(ok, error);
        }

        /// <summary>加载进度（JS loading 服务回报）：progress 0..1，小于 0 表示未知</summary>
        [Preserve]
        public static void OnLoading(double progress, string text)
        {
            PotRuntime.LoadProgress = (float)progress;
            PotRuntime.LoadText = text ?? "";
        }

        /// <summary>
        /// 性能快照（pot perf，JS 侧见 host.perfStats）：窗口是否激活、后台是否继续跑、帧率上限、垂直同步、分辨率、画质、
        /// 显卡与图形 API、是否多线程渲染、上一次渲染的 gfx 统计（draw 数,实际取原生指针次数,缓存命中次数）、V8 inspector 端口
        /// </summary>
        [Preserve]
        public static string PerfStats()
        {
            var level = QualitySettings.GetQualityLevel();
            var names = QualitySettings.names;
            var sb = new StringBuilder(256);
            sb.Append("{\"focused\":").Append(Application.isFocused ? "true" : "false");
            sb.Append(",\"runInBackground\":").Append(Application.runInBackground ? "true" : "false");
            sb.Append(",\"targetFrameRate\":").Append(Application.targetFrameRate);
            sb.Append(",\"vSync\":").Append(QualitySettings.vSyncCount);
            sb.Append(",\"width\":").Append(Screen.width).Append(",\"height\":").Append(Screen.height);
            sb.Append(",\"quality\":").Append(Json.Quote(level >= 0 && level < names.Length ? names[level] : level.ToString()));
            sb.Append(",\"gpu\":").Append(Json.Quote(SystemInfo.graphicsDeviceName));
            sb.Append(",\"api\":").Append(Json.Quote(SystemInfo.graphicsDeviceType.ToString()));
            sb.Append(",\"multithreaded\":").Append(SystemInfo.graphicsMultiThreaded ? "true" : "false");
            sb.Append(",\"gfx\":").Append(Json.Quote(PotGfx.FrameStats() ?? ""));
            sb.Append(",\"render\":").Append(PotRender.RenderStats());
            sb.Append(",\"jsDebugPort\":").Append(PotRuntime.JsDebugPort);
            sb.Append('}');
            return sb.ToString();
        }
    }
}
