using System;
using UnityEngine;

namespace Pot
{
    /// <summary>
    /// 发布期入口：从 Resources/pot-game（或 -potGame=目录）加载游戏并启动。
    /// com.pot.build 生成的启动场景里只有这一个组件。
    /// 启动期间显示与 Runner 相同的加载界面（PotLoadingScreen）。
    /// </summary>
    public class PotBoot : MonoBehaviour
    {
        [Serializable]
        class Manifest
        {
            public string id;
            public string name;
        }

        string title;

        void Start()
        {
            foreach (var arg in Environment.GetCommandLineArgs())
            {
                if (arg.StartsWith("-potGame=", StringComparison.Ordinal)) GameFS.Root = arg.Substring("-potGame=".Length);
            }
            GameFS.UseResources = true;
            title = ReadTitle();
            var runtime = PotRuntime.Ensure();
            runtime.Boot("");
        }

        static string ReadTitle()
        {
            try
            {
                var text = GameFS.ReadText("manifest.json");
                if (string.IsNullOrEmpty(text)) return null;
                var m = JsonUtility.FromJson<Manifest>(text);
                if (m == null) return null;
                return string.IsNullOrEmpty(m.name) ? m.id : m.name;
            }
            catch (Exception)
            {
                return null;
            }
        }

        void OnGUI()
        {
            GUI.depth = 0; // 画在游戏 UI（PotUIDrawer，depth 10）之上
            PotLoadingScreen.Draw(title);
        }
    }
}
