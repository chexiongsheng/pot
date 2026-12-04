using System.Globalization;
using UnityEngine;

namespace Pot
{
    /// <summary>
    /// 启动加载界面（Runner 外壳与发布期 PotBoot 共用同一份实现）：
    /// 不透明遮住半成品场景，显示游戏名、进度条与当前阶段；进度未知时画来回移动的滑块。
    /// 进度来自 JS loading 服务，经 PotHost.OnLoading 写入 PotRuntime.LoadProgress / LoadText。
    /// </summary>
    public static class PotLoadingScreen
    {
        static GUIStyle titleStyle, textStyle;

        /// <summary>运行时正在启动（应显示加载界面）</summary>
        public static bool Visible
        {
            get
            {
                var rt = PotRuntime.Instance;
                return rt != null && rt.Status == PotRuntime.RuntimeStatus.Booting;
            }
        }

        /// <summary>按 DPI 缩放后在整个屏幕上绘制；只能在 OnGUI 中调用。未在启动中则什么也不画</summary>
        public static void Draw(string title)
        {
            if (!Visible) return;
            var oldMatrix = GUI.matrix;
            var scale = Mathf.Max(1f, Screen.dpi / 120f);
            GUI.matrix = Matrix4x4.Scale(new Vector3(scale, scale, 1));
            Draw(Screen.width / scale, Screen.height / scale, title);
            GUI.matrix = oldMatrix;
        }

        /// <summary>在当前 GUI.matrix 下按给定逻辑尺寸绘制；只能在 OnGUI 中调用。未在启动中则什么也不画</summary>
        public static void Draw(float width, float height, string title)
        {
            var rt = PotRuntime.Instance;
            if (rt == null || rt.Status != PotRuntime.RuntimeStatus.Booting) return;
            if (titleStyle == null)
            {
                // 不能用 GUI.skin 的默认字体：它在 iOS 上缺字时回退到的系统字体没有简体字形（“加载游戏代码”只剩“加游代”）。
                // 与游戏界面一样走 PotFonts：发布包用内置字体（缺字回退 PingFang SC 等），否则直接取系统中文字体
                var font = PotFonts.Default(26);
                titleStyle = new GUIStyle(GUI.skin.label) { fontSize = 26, fontStyle = FontStyle.Bold, alignment = TextAnchor.MiddleCenter };
                if (font != null) titleStyle.font = font;
                titleStyle.normal.textColor = new Color(0.92f, 0.94f, 0.96f);
                textStyle = new GUIStyle(GUI.skin.label) { fontSize = 13, alignment = TextAnchor.MiddleCenter };
                if (font != null) textStyle.font = font;
                textStyle.normal.textColor = new Color(0.7f, 0.74f, 0.78f);
            }
            var old = GUI.color;
            GUI.color = new Color(0.055f, 0.06f, 0.07f, 1f);
            GUI.DrawTexture(new Rect(0, 0, width, height), Texture2D.whiteTexture);
            var w = Mathf.Min(520f, width - 64f);
            var x = (width - w) / 2f;
            var y = height * 0.5f;
            GUI.color = old;
            GUI.Label(new Rect(0, y - 70, width, 36), string.IsNullOrEmpty(title) ? "加载中" : title, titleStyle);
            // 进度条
            GUI.color = new Color(1f, 1f, 1f, 0.12f);
            GUI.DrawTexture(new Rect(x, y, w, 6), Texture2D.whiteTexture);
            GUI.color = new Color(0.35f, 0.75f, 1f, 0.95f);
            var p = PotRuntime.LoadProgress;
            var elapsed = Time.realtimeSinceStartup - rt.BootStartTime;
            if (p >= 0) GUI.DrawTexture(new Rect(x, y, w * Mathf.Clamp01(p), 6), Texture2D.whiteTexture);
            else
            {
                var seg = w * 0.22f;
                var t = Mathf.PingPong(elapsed * 0.8f, 1f);
                GUI.DrawTexture(new Rect(x + (w - seg) * t, y, seg, 6), Texture2D.whiteTexture);
            }
            GUI.color = old;
            var pct = p >= 0 ? Mathf.RoundToInt(Mathf.Clamp01(p) * 100) + "%  " : "";
            var text = string.IsNullOrEmpty(PotRuntime.LoadText) ? "启动中" : PotRuntime.LoadText;
            GUI.Label(new Rect(0, y + 14, width, 22), pct + text + "  " + elapsed.ToString("0.0", CultureInfo.InvariantCulture) + "s", textStyle);
        }
    }
}
