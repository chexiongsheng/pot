using UnityEngine;

namespace Pot.Player
{
    /// <summary>
    /// 发布包左上角的帧率显示，所有用 player 工程打出来的游戏都有。
    /// 不依赖启动场景（PotBoot.unity 每次打包重新生成），场景加载后自举，跨场景常驻。
    /// 每 0.5 秒统计一次平均帧率和最慢一帧耗时，只在统计时拼字符串，OnGUI 不产生垃圾。
    /// </summary>
    public class PotFpsOverlay : MonoBehaviour
    {
        const float SampleInterval = 0.5f;

        int frames;
        float elapsed;
        float worstDelta;
        string text = "FPS --";

        GUIStyle style;
        int styleFontSize;
        readonly GUIContent content = new GUIContent();

        [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.AfterSceneLoad)]
        static void Bootstrap()
        {
            if (FindObjectOfType<PotFpsOverlay>() != null) return;
            var go = new GameObject("PotFpsOverlay");
            go.hideFlags = HideFlags.HideInHierarchy | HideFlags.DontSave;
            DontDestroyOnLoad(go);
            go.AddComponent<PotFpsOverlay>();
        }

        void Update()
        {
            float dt = Time.unscaledDeltaTime;
            frames++;
            elapsed += dt;
            if (dt > worstDelta) worstDelta = dt;
            if (elapsed < SampleInterval) return;

            float fps = frames / elapsed;
            text = "FPS " + fps.ToString("0.0") + "  max " + (worstDelta * 1000f).ToString("0.0") + "ms";
            frames = 0;
            elapsed = 0f;
            worstDelta = 0f;
        }

        void OnGUI()
        {
            if (Event.current.type != EventType.Repaint) return;
            // PotUIDrawer 用 10，数值越小越靠上，帧率始终画在游戏界面之上
            GUI.depth = -100;

            // 按屏幕短边缩放字号，手机高分屏上也看得清
            int fontSize = Mathf.Max(12, Mathf.RoundToInt(Mathf.Min(Screen.width, Screen.height) * 0.028f));
            if (style == null || styleFontSize != fontSize)
            {
                style = new GUIStyle(GUI.skin.label) { fontSize = fontSize, fontStyle = FontStyle.Bold, wordWrap = false };
                styleFontSize = fontSize;
            }

            // 避开 iOS 刘海 / 灵动岛：safeArea 以左下为原点，GUI 以左上为原点
            Rect safe = Screen.safeArea;
            float pad = fontSize * 0.4f;
            float x = safe.xMin + pad;
            float y = (Screen.height - safe.yMax) + pad;

            content.text = text;
            Vector2 size = style.CalcSize(content);
            var rect = new Rect(x, y, size.x, size.y);

            style.normal.textColor = new Color(0f, 0f, 0f, 0.85f);
            style.Draw(new Rect(rect.x + 1.5f, rect.y + 1.5f, rect.width, rect.height), content, false, false, false, false);
            style.normal.textColor = Color.green;
            style.Draw(rect, content, false, false, false, false);
        }
    }
}
