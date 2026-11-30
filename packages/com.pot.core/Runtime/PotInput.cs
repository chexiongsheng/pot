using System;
using System.Collections.Generic;
using UnityEngine;
using UnityEngine.Scripting;

namespace Pot
{
    /// <summary>
    /// 输入桥。支持虚拟输入注入（Dev Server / AI 测试用），虚拟输入优先于真实输入。
    /// 轴：move（WASD/方向键）、look（鼠标）。键名：KeyCode 名（不区分大小写，如 space、w、mouse0）。
    /// </summary>
    [Preserve]
    public static class PotInput
    {
        [Preserve] public static float ax, ay;

        struct VirtualAxis
        {
            public float x, y;
            public int frames; // 0 表示一直保持到 clear
        }

        static readonly Dictionary<string, VirtualAxis> axes = new Dictionary<string, VirtualAxis>();
        static readonly HashSet<string> held = new HashSet<string>();
        static readonly HashSet<string> down = new HashSet<string>();
        static readonly HashSet<string> up = new HashSet<string>();
        static readonly List<string> tapRelease = new List<string>();
        static readonly Dictionary<string, KeyCode> keyCodes = new Dictionary<string, KeyCode>();

        [Preserve]
        public static void Axis(string name)
        {
            VirtualAxis v;
            if (axes.TryGetValue(name, out v))
            {
                ax = v.x; ay = v.y;
                return;
            }
            ax = 0; ay = 0;
            try
            {
                switch (name)
                {
                    case "move":
                        if (Input.GetKey(KeyCode.A) || Input.GetKey(KeyCode.LeftArrow)) ax -= 1;
                        if (Input.GetKey(KeyCode.D) || Input.GetKey(KeyCode.RightArrow)) ax += 1;
                        if (Input.GetKey(KeyCode.S) || Input.GetKey(KeyCode.DownArrow)) ay -= 1;
                        if (Input.GetKey(KeyCode.W) || Input.GetKey(KeyCode.UpArrow)) ay += 1;
                        break;
                    case "look":
                        ax = Input.GetAxis("Mouse X");
                        ay = Input.GetAxis("Mouse Y");
                        break;
                }
            }
            catch (Exception) { }
        }

        // ---- 触屏（004 第 20.4 节）：摇杆与屏幕按钮在运行时的 touch.ts，这里只给触点 ----

        /// <summary>TouchAt 的返回值：手指 id、位置（左上角为原点，像素）、本帧是否抬起（1 / 0）</summary>
        [Preserve] public static float tid, tx, ty, tend;

        static bool touchMode;
        static Vector3 touchMouse;

        /// <summary>本帧触点个数（含本帧抬起的）；最近的输入不是触屏（鼠标动过）时返回 -1。之后用 TouchAt(i) 逐个取</summary>
        [Preserve]
        public static int Touches()
        {
            try
            {
                var n = Input.touchCount;
                // Unity 用触屏模拟鼠标，手指离开后鼠标位置停在最后的触点；没有手指时鼠标又动了，才是真鼠标
                if (n > 0)
                {
                    touchMode = true;
                    touchMouse = Input.mousePosition;
                }
                else if (touchMode && Input.mousePosition != touchMouse) touchMode = false;
                return touchMode ? n : -1;
            }
            catch (Exception)
            {
                return -1;
            }
        }

        [Preserve]
        public static void TouchAt(int i)
        {
            var t = Input.GetTouch(i);
            tid = t.fingerId;
            tx = t.position.x;
            ty = Screen.height - t.position.y;
            tend = t.phase == TouchPhase.Ended || t.phase == TouchPhase.Canceled ? 1f : 0f;
        }

        static bool TryKeyCode(string name, out KeyCode code)
        {
            if (keyCodes.TryGetValue(name, out code)) return true;
            var ok = Enum.TryParse(name, true, out code);
            if (!ok && name.Length == 1 && char.IsDigit(name[0])) ok = Enum.TryParse("Alpha" + name, out code);
            if (ok) keyCodes[name] = code;
            return ok;
        }

        /// <summary>mode: 0 按住，1 本帧按下，2 本帧抬起</summary>
        [Preserve]
        public static bool Key(string name, int mode)
        {
            name = name.ToLowerInvariant();
            if (mode == 0 && held.Contains(name)) return true;
            if (mode == 1 && down.Contains(name)) return true;
            if (mode == 2 && up.Contains(name)) return true;
            KeyCode code;
            if (!TryKeyCode(name, out code)) return false;
            try
            {
                // 按下至少持续一帧（004 第 20.4 节）：同帧按下又抬起（触屏轻点、很快的点击）时本帧算按住，抬起推迟到下一帧
                var wentDown = Input.GetKeyDown(code);
                var wentUp = Input.GetKeyUp(code);
                var now = Input.GetKey(code);
                if (wentDown && wentUp && !now) tapNow.Add(name);
                if (mode == 1) return wentDown;
                if (mode == 2) return (wentUp && !tapNow.Contains(name)) || lateUp.Contains(name);
                return now || tapNow.Contains(name);
            }
            catch (Exception)
            {
                return false;
            }
        }

        /// <summary>本帧真实输入按下又抬起的键（本帧报按住）；上一帧这样的键（本帧报抬起）</summary>
        static readonly HashSet<string> tapNow = new HashSet<string>();
        static readonly HashSet<string> lateUp = new HashSet<string>();

        // ---- 鼠标 / 屏幕 ----

        /// <summary>Mouse()/Screen() 的返回值：鼠标位置（左上角为原点，像素）与屏幕尺寸</summary>
        [Preserve] public static float mx, my, sw, sh;

        /// <summary>锁定并隐藏鼠标（FPS 视角）；false 恢复</summary>
        [Preserve]
        public static void SetCursor(bool locked)
        {
            wantLock = locked;
            Cursor.lockState = locked ? CursorLockMode.Locked : CursorLockMode.None;
            Cursor.visible = !locked;
        }

        [Preserve]
        public static bool CursorLocked()
        {
            return Cursor.lockState == CursorLockMode.Locked || (Automated && wantLock);
        }

        [Preserve]
        public static void Mouse()
        {
            var p = Input.mousePosition;
            mx = p.x;
            my = Screen.height - p.y;
        }

        [Preserve]
        public static void ScreenSize()
        {
            sw = Screen.width;
            sh = Screen.height;
        }

        [Preserve]
        public static float Wheel()
        {
            return Input.mouseScrollDelta.y;
        }

        /// <summary>本帧键入的文字（退格为 \b，回车为 \n），输入框用</summary>
        [Preserve]
        public static string TextInput()
        {
            var real = Input.inputString ?? "";
            return virtualText.Length > 0 ? real + virtualText : real;
        }

        /// <summary>应用失去焦点时不应继续射击/移动（JS 用于自动暂停）</summary>
        [Preserve]
        public static bool Focused()
        {
            return Application.isFocused || Automated;
        }

        // ---- 虚拟输入注入 ----

        static bool wantLock;
        static string virtualText = "";

        /// <summary>注入键入的文字（\b 退格、\n 回车），在下一次 JS tick 中由 TextInput 读到一次</summary>
        public static void InjectText(string text)
        {
            Touch();
            virtualText += text ?? "";
        }
        static float automatedUntil = -1f;

        /// <summary>
        /// 自动化（AI 注入输入）期间窗口可能不在前台，拿不到真实焦点和鼠标锁定。
        /// 最近 10 秒内有注入，或仍有按住的虚拟键/轴时，Focused 视为 true，CursorLocked 按游戏请求的锁定状态返回。
        /// </summary>
        public static bool Automated => held.Count > 0 || axes.Count > 0 || Time.unscaledTime < automatedUntil;

        static void Touch() { automatedUntil = Time.unscaledTime + 10f; }

        public static void SetAxis(string name, float x, float y, int frames)
        {
            Touch();
            axes[name] = new VirtualAxis { x = x, y = y, frames = Math.Max(0, frames) };
        }

        /// <summary>mode: down / up / tap（按下一帧后抬起）</summary>
        public static void InjectKey(string name, string mode)
        {
            Touch();
            name = name.ToLowerInvariant();
            switch (mode)
            {
                case "down":
                    if (held.Add(name)) down.Add(name);
                    break;
                case "up":
                    if (held.Remove(name)) up.Add(name);
                    break;
                default:
                    held.Add(name);
                    down.Add(name);
                    tapRelease.Add(name);
                    break;
            }
        }

        public static void ClearVirtual()
        {
            automatedUntil = -1f;
            virtualText = "";
            axes.Clear();
            held.Clear();
            down.Clear();
            up.Clear();
            tapRelease.Clear();
        }

        /// <summary>每帧 JS tick 之后调用：推进虚拟输入的帧状态</summary>
        public static void EndFrame()
        {
            virtualText = "";
            down.Clear();
            up.Clear();
            lateUp.Clear();
            if (tapNow.Count > 0)
            {
                lateUp.UnionWith(tapNow);
                tapNow.Clear();
            }
            if (tapRelease.Count > 0)
            {
                foreach (var name in tapRelease)
                {
                    held.Remove(name);
                    up.Add(name);
                }
                tapRelease.Clear();
            }
            if (axes.Count > 0)
            {
                List<string> expired = null;
                var keys = new List<string>(axes.Keys);
                foreach (var key in keys)
                {
                    var v = axes[key];
                    if (v.frames <= 0) continue;
                    v.frames--;
                    if (v.frames == 0)
                    {
                        if (expired == null) expired = new List<string>();
                        expired.Add(key);
                    }
                    else axes[key] = v;
                }
                if (expired != null) foreach (var key in expired) axes.Remove(key);
            }
        }
    }
}
