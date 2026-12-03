using System;
using System.IO;
using UnityEditor;
using UnityEditor.Build;
using UnityEditor.Build.Reporting;
using UnityEditor.SceneManagement;
using UnityEngine;

/// <summary>
/// Runner 构建。Runner 场景是空的：PotRunner 通过 RuntimeInitializeOnLoadMethod 自动创建。
/// batchmode：-executeMethod RunnerBuild.BuildWin64|BuildAndroid|BuildMacOS|BuildIOS [-potOut=Builds/Win64/PotRunner.exe]
/// </summary>
public static class RunnerBuild
{
    const string ScenePath = "Assets/Scenes/Runner.unity";

    [MenuItem("pot/Build Runner (Win64)", false, 20)]
    public static void BuildWin64()
    {
        Build(BuildTarget.StandaloneWindows64, "Builds/Win64/PotRunner.exe");
    }

    [MenuItem("pot/Build Runner (Android)", false, 21)]
    public static void BuildAndroid()
    {
        Build(BuildTarget.Android, "Builds/Android/PotRunner.apk");
    }

    [MenuItem("pot/Build Runner (macOS)", false, 22)]
    public static void BuildMacOS()
    {
        Build(BuildTarget.StandaloneOSX, "Builds/macOS/PotRunner.app");
    }

    /// <summary>iOS：输出 Xcode 工程目录，签名与安装在 Xcode 中完成</summary>
    [MenuItem("pot/Build Runner (iOS)", false, 23)]
    public static void BuildIOS()
    {
        Build(BuildTarget.iOS, "Builds/iOS");
    }

    static void Build(BuildTarget target, string defaultOut)
    {
        var code = 0;
        try
        {
            EnsureScene();
            Pot.Build.PotBuild.EnsurePuertsGenerated();
            Pot.Build.PotPipeline.Ensure();
            PlayerSettings.productName = "pot Runner";
            PlayerSettings.companyName = "pot";
            PlayerSettings.runInBackground = true;
            PlayerSettings.fullScreenMode = FullScreenMode.Windowed;
            PlayerSettings.defaultScreenWidth = 1280;
            PlayerSettings.defaultScreenHeight = 720;
            PlayerSettings.resizableWindow = true;
            PlayerSettings.SetApplicationIdentifier(BuildTargetGroup.Android, "dev.pot.runner");
            PlayerSettings.SetApplicationIdentifier(BuildTargetGroup.iOS, "dev.pot.runner");
            // Runner 需要明文 ws:// 连接局域网 Dev Server
            PlayerSettings.insecureHttpOption = InsecureHttpOption.AlwaysAllowed;
            // IL2CPP（Win64 / Android）：JS 通过反射访问 CS.Pot.*，复制 link.xml 防裁剪
            Pot.Build.PotBuild.CopyLinkXml();
            AssetDatabase.Refresh();
            PlayerSettings.SetScriptingBackend(NamedBuildTarget.Standalone, ScriptingImplementation.IL2CPP);
            PlayerSettings.SetManagedStrippingLevel(NamedBuildTarget.Standalone, ManagedStrippingLevel.Minimal);
            PlayerSettings.SetScriptingBackend(NamedBuildTarget.Android, ScriptingImplementation.IL2CPP);
            PlayerSettings.SetManagedStrippingLevel(NamedBuildTarget.Android, ManagedStrippingLevel.Minimal);
            PlayerSettings.Android.targetArchitectures = AndroidArchitecture.ARM64;
            // pot_gfx：Android 只有 GLES3 后端（单线程渲染）
            Pot.Build.PotBuild.ConfigureAndroidGfx();
            // pot_gfx：macOS 只有 Metal 后端，出 arm64 + x86_64 通用包
            Pot.Build.PotBuild.ConfigureMacGfx();
            // pot_gfx：iOS 是 Metal 后端（静态库），最低 iOS 13
            Pot.Build.PotBuild.ConfigureIosGfx();
            AssetDatabase.SaveAssets();

            var output = Arg("potOut") ?? defaultOut;
            var report = BuildPipeline.BuildPlayer(new BuildPlayerOptions
            {
                scenes = new[] { ScenePath },
                locationPathName = Path.GetFullPath(output),
                target = target,
                targetGroup = BuildPipeline.GetBuildTargetGroup(target),
                options = BuildOptions.None,
            });
            Debug.Log("[pot] Runner 构建结果：" + report.summary.result + " → " + output + "，" + (report.summary.totalSize / 1024) + " KB");
            if (report.summary.result != BuildResult.Succeeded) code = 2;
        }
        catch (Exception e)
        {
            Debug.LogError("[pot] Runner 构建失败：" + e);
            code = 1;
        }
        if (Application.isBatchMode) EditorApplication.Exit(code);
    }

    static void EnsureScene()
    {
        if (File.Exists(ScenePath)) return;
        Directory.CreateDirectory(Path.GetDirectoryName(ScenePath));
        var scene = EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single);
        EditorSceneManager.SaveScene(scene, ScenePath);
        EditorBuildSettings.scenes = new[] { new EditorBuildSettingsScene(ScenePath, true) };
        AssetDatabase.Refresh();
    }

    static string Arg(string name)
    {
        var prefix = "-" + name + "=";
        foreach (var arg in Environment.GetCommandLineArgs())
            if (arg.StartsWith(prefix, StringComparison.Ordinal)) return arg.Substring(prefix.Length);
        return null;
    }

#if UNITY_IOS
    /// <summary>iOS 14+ 访问局域网（ws:// 连 Dev Server）会弹本地网络授权，Info.plist 需要 NSLocalNetworkUsageDescription</summary>
    class IosPlist : IPostprocessBuildWithReport
    {
        public int callbackOrder { get { return 0; } }

        public void OnPostprocessBuild(BuildReport report)
        {
            if (report.summary.platform != BuildTarget.iOS) return;
            var file = Path.Combine(report.summary.outputPath, "Info.plist");
            if (!File.Exists(file)) return;
            var plist = new UnityEditor.iOS.Xcode.PlistDocument();
            plist.ReadFromFile(file);
            plist.root.SetString("NSLocalNetworkUsageDescription", "pot Runner 需要连接局域网内的 Dev Server 以加载和热重载游戏");
            plist.WriteToFile(file);
        }
    }
#endif
}
