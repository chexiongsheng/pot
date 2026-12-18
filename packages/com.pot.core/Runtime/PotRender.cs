using System;
using System.Collections.Generic;
using System.Reflection;
using System.Text;
using UnityEngine;
using UnityEngine.Rendering;
using UnityEngine.Rendering.Universal;
using UnityEngine.Scripting;
using Object = UnityEngine.Object;

namespace Pot
{
    /// <summary>
    /// 通用渲染能力（URP）：后处理、程序化天空与环境反射、高度雾、天气（湿润/积水/雨滴波纹的全局量）、平面反射、画质、文字转贴图。
    /// 统一入口 Configure(kind, json)：json 中缺省的字段保持不变（数值字段初值为 NaN，整型开关为 -1）。
    /// 颜色一律为 sRGB 数组 [r,g,b] 或 [r,g,b,a]。
    /// </summary>
    [Preserve]
    public static class PotRender
    {
        // ---------------- 配置结构 ----------------

        [Serializable]
        class PostCfg
        {
            public int enabled = -1;
            public int tonemap = -1;       // 0 无 1 Neutral 2 ACES
            public int antialias = -1;     // 0 无 1 FXAA 2 SMAA
            public float exposure = float.NaN, contrast = float.NaN, saturation = float.NaN;
            public float temperature = float.NaN, tint = float.NaN;
            public float bloom = float.NaN, bloomThreshold = float.NaN, bloomScatter = float.NaN;
            public float vignette = float.NaN, vignetteSmooth = float.NaN, grain = float.NaN, chromatic = float.NaN;
            public float ao = float.NaN, aoRadius = float.NaN, aoDirect = float.NaN;
            public float[] filter, bloomTint, shadows, highlights, vignetteColor;
        }

        [Serializable]
        class SkyCfg
        {
            public float[] zenith, horizon, horizonAway, ground, sun, cloudColor;
            public float sunSize = float.NaN, sunGlow = float.NaN, clouds = float.NaN, cloudSpeed = float.NaN, horizonFog = float.NaN, exposure = float.NaN;
            public int reflection = -1;        // 1 用实时反射探针捕捉天空作为环境反射
            public int reflectionSize = -1;
            public float reflectionIntensity = float.NaN;
            public int ambient = -1;           // 1 用天空计算环境光（球谐）
        }

        [Serializable]
        class FogCfg
        {
            public float[] color;
            public float density = float.NaN, height = float.NaN, @base = float.NaN, sun = float.NaN;
        }

        [Serializable]
        class WeatherCfg
        {
            // 雨丝由运行时用 gfx 绘制（004 第 21.4 节），宿主只管内置材质读取的全局量
            public float wetness = float.NaN, puddles = float.NaN, rain = float.NaN;
        }

        [Serializable]
        class ReflectionCfg
        {
            public int enabled = -1;
            public float height = float.NaN, scale = float.NaN;
            public int exclude = -1;           // 不进反射的层掩码
            public int shadows = -1;
        }

        [Serializable]
        class QualityCfg
        {
            public float renderScale = float.NaN, shadowDistance = float.NaN;
            public int msaa = -1, shadowResolution = -1, hdr = -1, cascades = -1;
        }

        [Serializable]
        class TextCfg
        {
            public string text = "";
            public int width = 256, height = 64, size = 48;
            public float[] color, background;
            public int align = 1;              // 0 左 1 中 2 右
            public int bold;
            public float x = float.NaN, y = float.NaN; // 可选：起点（像素，左下为原点）
            public float letterSpacing;
        }

        static bool Has(float v) { return !float.IsNaN(v); }

        static Color Col(float[] a, Color fallback)
        {
            if (a == null || a.Length < 3) return fallback;
            return new Color(a[0], a[1], a[2], a.Length > 3 ? a[3] : 1f);
        }

        static Vector4 Lin(Color c)
        {
            return PotScene.HdrToLinear(c.r, c.g, c.b, c.a);
        }

        // ---------------- 入口 ----------------

        /// <summary>配置渲染能力。kind：post / sky / fog / weather / reflection / quality / refresh。返回空串表示成功，否则为错误信息</summary>
        [Preserve]
        public static string Configure(string kind, string json)
        {
            try
            {
                PotRenderDriver.Ensure();
                if (string.IsNullOrEmpty(json)) json = "{}";
                switch (kind)
                {
                    case "post": Post(json); break;
                    case "sky": Sky(json); break;
                    case "fog": Fog(json); break;
                    case "weather": Weather(json); break;
                    case "reflection": Reflection(json); break;
                    case "quality": Quality(json); break;
                    case "refresh": RefreshEnvironment(); break;
                    default: return "未知的渲染配置：" + kind;
                }
                return "";
            }
            catch (Exception e)
            {
                Debug.LogException(e);
                return e.Message;
            }
        }

        // ---------------- 后处理 ----------------

        static Volume volume;
        static VolumeProfile profile;

        static T Comp<T>() where T : VolumeComponent
        {
            T c;
            if (!profile.TryGet(out c)) c = profile.Add<T>(false);
            c.active = true;
            return c;
        }

        static void Post(string json)
        {
            var cfg = new PostCfg();
            JsonUtility.FromJsonOverwrite(json, cfg);
            if (volume == null)
            {
                var go = new GameObject("PotPostVolume");
                Object.DontDestroyOnLoad(go);
                volume = go.AddComponent<Volume>();
                volume.isGlobal = true;
                volume.priority = 10;
                profile = ScriptableObject.CreateInstance<VolumeProfile>();
                volume.sharedProfile = profile;
                Comp<Tonemapping>().mode.Override(TonemappingMode.ACES);
            }
            var cam = PotScene.Camera;
            var data = cam.GetUniversalAdditionalCameraData();
            if (cfg.enabled >= 0) data.renderPostProcessing = cfg.enabled > 0;
            else data.renderPostProcessing = true;
            if (cfg.antialias >= 0)
            {
                data.antialiasing = cfg.antialias == 0 ? AntialiasingMode.None : cfg.antialias == 1 ? AntialiasingMode.FastApproximateAntialiasing : AntialiasingMode.SubpixelMorphologicalAntiAliasing;
                data.antialiasingQuality = AntialiasingQuality.High;
            }
            if (cfg.tonemap >= 0) Comp<Tonemapping>().mode.Override(cfg.tonemap == 0 ? TonemappingMode.None : cfg.tonemap == 1 ? TonemappingMode.Neutral : TonemappingMode.ACES);

            if (Has(cfg.exposure) || Has(cfg.contrast) || Has(cfg.saturation) || cfg.filter != null)
            {
                var ca = Comp<ColorAdjustments>();
                if (Has(cfg.exposure)) ca.postExposure.Override(cfg.exposure);
                if (Has(cfg.contrast)) ca.contrast.Override(cfg.contrast);
                if (Has(cfg.saturation)) ca.saturation.Override(cfg.saturation);
                if (cfg.filter != null) ca.colorFilter.Override(Col(cfg.filter, Color.white));
            }
            if (Has(cfg.temperature) || Has(cfg.tint))
            {
                var wb = Comp<WhiteBalance>();
                if (Has(cfg.temperature)) wb.temperature.Override(cfg.temperature);
                if (Has(cfg.tint)) wb.tint.Override(cfg.tint);
            }
            if (cfg.shadows != null || cfg.highlights != null)
            {
                var smh = Comp<ShadowsMidtonesHighlights>();
                if (cfg.shadows != null) smh.shadows.Override(new Vector4(cfg.shadows[0], cfg.shadows[1], cfg.shadows[2], cfg.shadows.Length > 3 ? cfg.shadows[3] : 0));
                if (cfg.highlights != null) smh.highlights.Override(new Vector4(cfg.highlights[0], cfg.highlights[1], cfg.highlights[2], cfg.highlights.Length > 3 ? cfg.highlights[3] : 0));
            }
            if (Has(cfg.bloom) || Has(cfg.bloomThreshold) || Has(cfg.bloomScatter) || cfg.bloomTint != null)
            {
                var b = Comp<Bloom>();
                if (Has(cfg.bloom)) b.intensity.Override(cfg.bloom);
                if (Has(cfg.bloomThreshold)) b.threshold.Override(cfg.bloomThreshold);
                if (Has(cfg.bloomScatter)) b.scatter.Override(cfg.bloomScatter);
                if (cfg.bloomTint != null) b.tint.Override(Col(cfg.bloomTint, Color.white));
                b.highQualityFiltering.Override(true);
            }
            if (Has(cfg.vignette) || Has(cfg.vignetteSmooth) || cfg.vignetteColor != null)
            {
                var v = Comp<Vignette>();
                if (Has(cfg.vignette)) v.intensity.Override(cfg.vignette);
                if (Has(cfg.vignetteSmooth)) v.smoothness.Override(cfg.vignetteSmooth);
                if (cfg.vignetteColor != null) v.color.Override(Col(cfg.vignetteColor, Color.black));
            }
            if (Has(cfg.grain))
            {
                var g = Comp<FilmGrain>();
                g.type.Override(FilmGrainLookup.Thin1);
                g.intensity.Override(cfg.grain);
            }
            if (Has(cfg.chromatic)) Comp<ChromaticAberration>().intensity.Override(cfg.chromatic);
            if (Has(cfg.ao) || Has(cfg.aoRadius) || Has(cfg.aoDirect)) Ssao(cfg.ao, cfg.aoRadius, cfg.aoDirect);
        }

        /// <summary>
        /// SSAO 渲染特性（URP 内部类型，反射设置）。intensity 为 0 时关闭。
        /// 移动端默认关闭（MobileCaps，006 第 6.4 节）：网页宿主没有 SSAO，开着会让 App 多画一遍
        /// 场景的深度法线预渲染，saltline 实测低画质档（唯一关 SSAO 的档）是唯一能到 30 帧的档。
        /// 命令行 -potMobileSsao=1 可在移动端强制打开，-potMobileSsao=0 在桌面上强制关闭。
        /// </summary>
        static void Ssao(float intensity, float radius, float direct)
        {
            if (Has(intensity)) intensity = MobileSsao ? intensity : 0f;
            foreach (var f in Resources.FindObjectsOfTypeAll<ScriptableRendererFeature>())
            {
                if (f == null || f.GetType().Name != "ScreenSpaceAmbientOcclusion") continue;
                if (Has(intensity)) f.SetActive(intensity > 0);
                var sf = f.GetType().GetField("m_Settings", BindingFlags.Instance | BindingFlags.NonPublic);
                if (sf == null) continue;
                var s = sf.GetValue(f);
                SetField(s, "Intensity", intensity > 0 ? intensity : float.NaN);
                SetField(s, "Radius", radius);
                SetField(s, "DirectLightingStrength", direct);
                sf.SetValue(f, s);
            }
        }

        static void SetField(object o, string name, float v)
        {
            if (o == null || !Has(v)) return;
            var fi = o.GetType().GetField(name, BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic);
            if (fi != null && fi.FieldType == typeof(float)) fi.SetValue(o, v);
        }

        // ---------------- 天空与环境 ----------------

        static Material skyMat;
        static ReflectionProbe probe;
        static int probeDelay = -1;
        static bool skyAmbient;

        /// <summary>环境反射立方体贴图（sky 配置开启 reflection 时有效），供运行时着色器的 pot_EnvMap 使用</summary>
        internal static Texture EnvTexture => probe != null ? probe.realtimeTexture : null;

        /// <summary>当前会话是否启用了程序化天空盒（区别于 Unity 场景自带的默认天空盒）</summary>
        internal static bool HasSky => skyMat != null && RenderSettings.skybox == skyMat;

        static void Sky(string json)
        {
            var cfg = new SkyCfg();
            JsonUtility.FromJsonOverwrite(json, cfg);
            if (skyMat == null) skyMat = new Material(PotScene.LoadShader("pot/PotSky", "Skybox/Procedural")) { name = "PotSky" };
            if (cfg.zenith != null) skyMat.SetColor("_Zenith", Col(cfg.zenith, Color.blue));
            if (cfg.horizon != null) skyMat.SetColor("_Horizon", Col(cfg.horizon, Color.white));
            if (cfg.horizonAway != null) skyMat.SetColor("_HorizonAway", Col(cfg.horizonAway, Color.white));
            if (cfg.ground != null) skyMat.SetColor("_Ground", Col(cfg.ground, Color.gray));
            if (cfg.cloudColor != null) skyMat.SetColor("_CloudColor", Col(cfg.cloudColor, Color.gray));
            if (cfg.sun != null) skyMat.SetVector("_SunColor", Lin(Col(cfg.sun, Color.white)));
            if (Has(cfg.sunSize)) skyMat.SetFloat("_SunSize", cfg.sunSize);
            if (Has(cfg.sunGlow)) skyMat.SetFloat("_SunGlow", cfg.sunGlow);
            if (Has(cfg.clouds)) skyMat.SetFloat("_Clouds", cfg.clouds);
            if (Has(cfg.cloudSpeed)) skyMat.SetFloat("_CloudSpeed", cfg.cloudSpeed);
            if (Has(cfg.horizonFog)) skyMat.SetFloat("_HorizonFog", cfg.horizonFog);
            if (Has(cfg.exposure)) skyMat.SetFloat("_Exposure", cfg.exposure);
            RenderSettings.skybox = skyMat;
            PotScene.Camera.clearFlags = CameraClearFlags.Skybox;
            if (cfg.ambient >= 0) skyAmbient = cfg.ambient > 0;
            if (skyAmbient) RenderSettings.ambientMode = AmbientMode.Skybox;
            if (Has(cfg.reflectionIntensity)) RenderSettings.reflectionIntensity = Mathf.Clamp(cfg.reflectionIntensity, 0, 1);
            if (cfg.reflection != 0)
            {
                if (probe == null)
                {
                    var go = new GameObject("PotEnvProbe");
                    Object.DontDestroyOnLoad(go);
                    probe = go.AddComponent<ReflectionProbe>();
                    probe.mode = ReflectionProbeMode.Realtime;
                    probe.refreshMode = ReflectionProbeRefreshMode.ViaScripting;
                    probe.timeSlicingMode = ReflectionProbeTimeSlicingMode.NoTimeSlicing;
                    probe.clearFlags = ReflectionProbeClearFlags.Skybox;
                    probe.cullingMask = 0;
                    probe.size = new Vector3(100000, 100000, 100000);
                    probe.hdr = true;
                    probe.importance = 0;
                    probe.boxProjection = false;
                    probe.resolution = 128;
                }
                if (cfg.reflectionSize > 0) probe.resolution = Mathf.ClosestPowerOfTwo(Mathf.Clamp(cfg.reflectionSize, 16, 1024));
            }
            else if (probe != null)
            {
                Object.Destroy(probe.gameObject);
                probe = null;
            }
            RefreshEnvironment();
        }

        /// <summary>天空或太阳改变后重新捕捉环境反射与环境光（延迟两帧，等太阳方向同步到着色器）</summary>
        [Preserve]
        public static void RefreshEnvironment()
        {
            probeDelay = 2;
        }

        static void DoRefresh()
        {
            SyncSun();
            if (RenderSettings.ambientMode == AmbientMode.Skybox && RenderSettings.skybox != null) DynamicGI.UpdateEnvironment();
            if (probe != null) probe.RenderProbe();
        }

        // ---------------- 雾 ----------------

        static void Fog(string json)
        {
            var cfg = new FogCfg();
            JsonUtility.FromJsonOverwrite(json, cfg);
            if (cfg.color != null) Shader.SetGlobalColor("_PotFogColor", Col(cfg.color, Color.gray));
            if (Has(cfg.density)) Shader.SetGlobalFloat("_PotFogDensity", Mathf.Max(0, cfg.density));
            if (Has(cfg.height)) Shader.SetGlobalFloat("_PotFogHeight", Mathf.Max(0, cfg.height));
            if (Has(cfg.@base)) Shader.SetGlobalFloat("_PotFogBase", cfg.@base);
            if (Has(cfg.sun)) Shader.SetGlobalFloat("_PotFogSun", Mathf.Max(0, cfg.sun));
        }

        // ---------------- 天气 ----------------

        /// <summary>湿润、积水、雨滴波纹（PotLit 读取的全局量）；雨丝由运行时用 gfx 绘制</summary>
        static void Weather(string json)
        {
            var cfg = new WeatherCfg();
            JsonUtility.FromJsonOverwrite(json, cfg);
            if (Has(cfg.wetness)) Shader.SetGlobalFloat("_PotWetness", Mathf.Clamp01(cfg.wetness));
            if (Has(cfg.puddles)) Shader.SetGlobalFloat("_PotPuddles", Mathf.Clamp01(cfg.puddles));
            if (Has(cfg.rain)) Shader.SetGlobalFloat("_PotRain", Mathf.Clamp01(cfg.rain));
        }

        // ---------------- 平面反射 ----------------

        static Camera planarCam;
        static RenderTexture planarRT;
        static float planarHeight;
        static float planarScale = 0.5f;
        static int planarExclude;

        /// <summary>
        /// 移动端的平面反射缩放上限（MobileCaps）：倒影要再画一遍场景几何，是 iOS 上最贵的几项之一，
        /// 因此把倒影贴图压到画面的 0.25 边长（像素数 1/16），湿地面看着仍然成立。
        /// </summary>
        static float MobilePlanarScale = ReadMobilePlanarScale();

        /// <summary>读取 -potMobilePlanar（0 表示移动端不开平面反射），缺省 0.25</summary>
        static float ReadMobilePlanarScale()
        {
            foreach (var arg in Environment.GetCommandLineArgs())
                if (arg.StartsWith("-potMobilePlanar=", StringComparison.Ordinal)
                    && float.TryParse(arg.Substring("-potMobilePlanar=".Length), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var v))
                    return Mathf.Clamp(v, 0f, 1f);
            return 0.25f;
        }

        /// <summary>
        /// 移动端平面反射的刷新间隔（006 第 6.8 节）：每 N 帧画一次镜像相机，其余帧沿用上一张倒影。
        /// 采样时用倒影那一帧的镜像 VP 矩阵投影（_PotPlanarVP / pot_PlanarVP），相机移动时倒影仍贴着地面，只是内容晚一帧。
        /// 命令行 -potMobilePlanarEvery=1 恢复每帧刷新。
        /// </summary>
        public static int MobilePlanarEvery = ReadMobilePlanarEvery();

        static int ReadMobilePlanarEvery()
        {
            foreach (var arg in Environment.GetCommandLineArgs())
                if (arg.StartsWith("-potMobilePlanarEvery=", StringComparison.Ordinal)
                    && int.TryParse(arg.Substring("-potMobilePlanarEvery=".Length), out var v))
                    return Mathf.Clamp(v, 1, 8);
            return 2;
        }

        /// <summary>实际生效的平面反射刷新间隔：桌面每帧，移动端取 MobilePlanarEvery</summary>
        static int PlanarEvery => MobileCaps ? MobilePlanarEvery : 1;
        static int planarFrame;
        /// <summary>镜像相机累计实际渲染与跳过的帧数（RenderStats 观察用）</summary>
        static int planarRendered, planarSkipped;

        /// <summary>实际生效的平面反射缩放：桌面取配置值，移动端再夹到上限</summary>
        static float EffectivePlanarScale => MobileCaps ? Mathf.Min(planarScale, MobilePlanarScale) : planarScale;

        /// <summary>给 PotGfx：平面反射贴图（未启用时为 null）、反射平面高度、镜像相机</summary>
        internal static Texture PlanarTexture => planarCam != null ? planarRT : null;
        internal static float PlanarHeight => planarHeight;
        internal static Camera PlanarCamera => planarCam;

        static void Reflection(string json)
        {
            var cfg = new ReflectionCfg();
            JsonUtility.FromJsonOverwrite(json, cfg);
            if (Has(cfg.height)) planarHeight = cfg.height;
            if (Has(cfg.scale)) planarScale = Mathf.Clamp(cfg.scale, 0.1f, 1f);
            if (cfg.exclude >= 0) planarExclude = cfg.exclude;
            Shader.SetGlobalFloat("_PotPlanarHeight", planarHeight);
            if (cfg.enabled == 0 || (Has(cfg.scale) && cfg.scale <= 0) || EffectivePlanarScale <= 0f)
            {
                DestroyPlanar();
                return;
            }
            if (planarCam == null)
            {
                var go = new GameObject("PotPlanarCamera");
                Object.DontDestroyOnLoad(go);
                planarCam = go.AddComponent<Camera>();
                planarCam.enabled = true;
                var d = planarCam.GetUniversalAdditionalCameraData();
                d.renderPostProcessing = false;
                d.antialiasing = AntialiasingMode.None;
                d.requiresDepthOption = CameraOverrideOption.Off;
                d.requiresColorOption = CameraOverrideOption.Off;
                d.renderShadows = false;
            }
            // 移动端倒影里不画阴影（倒影贴图只有 1/16 像素，阴影几乎看不出，却要再走一遍阴影采样）
            if (cfg.shadows >= 0) planarCam.GetUniversalAdditionalCameraData().renderShadows = cfg.shadows > 0 && !MobileCaps;
            if (planarRT != null) { planarCam.targetTexture = null; planarRT.Release(); Object.Destroy(planarRT); planarRT = null; }
            EnsurePlanarRT();
            // 新贴图是空的，下一帧必须画
            planarFrame = 0;
            planarCam.enabled = true;
        }

        static void EnsurePlanarRT()
        {
            var main = PotScene.Camera;
            var scale = EffectivePlanarScale;
            var w = Mathf.Max(64, (int)(main.pixelWidth * scale));
            var h = Mathf.Max(64, (int)(main.pixelHeight * scale));
            if (planarRT != null && planarRT.width == w && planarRT.height == h) return;
            if (planarRT != null) { planarCam.targetTexture = null; planarRT.Release(); Object.Destroy(planarRT); }
            planarRT = new RenderTexture(w, h, 24, RenderTextureFormat.DefaultHDR) { name = "PotPlanar", useMipMap = true, autoGenerateMips = true, wrapMode = TextureWrapMode.Clamp, filterMode = FilterMode.Trilinear };
            planarRT.Create();
            planarCam.targetTexture = planarRT;
            Shader.SetGlobalTexture("_PotPlanarTex", planarRT);
        }

        static void DestroyPlanar()
        {
            if (planarRT != null) { if (planarCam != null) planarCam.targetTexture = null; planarRT.Release(); Object.Destroy(planarRT); }
            planarRT = null;
            if (planarCam != null) Object.Destroy(planarCam.gameObject);
            planarCam = null;
            Shader.SetGlobalFloat("_PotPlanarOn", 0);
        }

        static void UpdatePlanar()
        {
            if (planarCam == null) return;
            var every = PlanarEvery;
            Shader.SetGlobalFloat("_PotPlanarLag", every > 1 ? 1f : 0f);
            // 跳过的帧：镜像相机不渲染，位置与投影也保持不动，pot_PlanarVP 与 _PotPlanarVP 仍对应贴图里那一帧
            if (every > 1 && planarFrame++ % every != 0)
            {
                planarCam.enabled = false;
                planarSkipped++;
                return;
            }
            planarCam.enabled = true;
            planarRendered++;
            var main = PotScene.Camera;
            EnsurePlanarRT();
            planarCam.depth = main.depth - 10;
            planarCam.fieldOfView = main.fieldOfView;
            planarCam.nearClipPlane = main.nearClipPlane;
            planarCam.farClipPlane = main.farClipPlane;
            planarCam.aspect = main.aspect;
            planarCam.clearFlags = main.clearFlags == CameraClearFlags.Skybox ? CameraClearFlags.Skybox : CameraClearFlags.SolidColor;
            planarCam.backgroundColor = main.backgroundColor;
            planarCam.cullingMask = main.cullingMask & ~planarExclude;
            var t = main.transform;
            var h = planarHeight;
            var p = t.position;
            var f = t.forward;
            var u = t.up;
            planarCam.transform.position = new Vector3(p.x, 2 * h - p.y, p.z);
            planarCam.transform.rotation = Quaternion.LookRotation(new Vector3(f.x, -f.y, f.z), new Vector3(u.x, -u.y, u.z));
            planarCam.ResetProjectionMatrix();
            var w2c = planarCam.worldToCameraMatrix;
            var cpos = w2c.MultiplyPoint(new Vector3(0, h + 0.02f, 0));
            var cn = w2c.MultiplyVector(Vector3.up).normalized;
            var plane = new Vector4(cn.x, cn.y, cn.z, -Vector3.Dot(cpos, cn));
            planarCam.projectionMatrix = planarCam.CalculateObliqueMatrix(plane);
            // 非 GPU 投影：uv = ndc.xy*0.5+0.5（与 PotGfx 的 pot_PlanarVP 同约定），供 PotLit 在降刷新时按倒影那一帧投影
            Shader.SetGlobalMatrix("_PotPlanarVP", planarCam.projectionMatrix * planarCam.worldToCameraMatrix);
        }

        internal static void BeginCamera(ScriptableRenderContext ctx, Camera cam)
        {
            Shader.SetGlobalFloat("_PotPlanarOn", planarCam != null && cam != planarCam && planarRT != null ? 1f : 0f);
        }

        // ---------------- 画质 ----------------

        /// <summary>
        /// 像素比上限，与网页宿主的 maxPixelRatio 默认值一致（006 第 6.3 节）：iPhone 原生 3x 时按 2x 渲染，
        /// 像素数约为原来的 44%。命令行 -potMaxPixelRatio=3 可放开（0 或负数表示不限）。只对移动平台生效。
        /// </summary>
        public static float MaxPixelRatio = ReadMaxPixelRatio();

        /// <summary>画质档位给的 renderScale（未乘像素比上限）</summary>
        static float baseRenderScale = 1f;

        static float ReadMaxPixelRatio()
        {
            foreach (var arg in Environment.GetCommandLineArgs())
                if (arg.StartsWith("-potMaxPixelRatio=", StringComparison.Ordinal)
                    && float.TryParse(arg.Substring("-potMaxPixelRatio=".Length), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var v))
                    return v;
            return 2f;
        }

        /// <summary>设备像素比（对应网页 devicePixelRatio）：iOS 以 163dpi 为 1x，Android 以 160dpi 为 1x；桌面返回 1</summary>
        public static float DevicePixelRatio()
        {
            if (!Application.isMobilePlatform) return 1f;
            var dpi = Screen.dpi;
            if (dpi <= 0) return 1f;
            return Mathf.Max(1f, dpi / (Application.platform == RuntimePlatform.IPhonePlayer ? 163f : 160f));
        }

        /// <summary>像素比上限折算成的渲染缩放（≤1）</summary>
        public static float PixelRatioScale()
        {
            if (MaxPixelRatio <= 0) return 1f;
            var ratio = DevicePixelRatio();
            return ratio > MaxPixelRatio ? MaxPixelRatio / ratio : 1f;
        }

        /// <summary>
        /// 移动端画质上限总开关：默认在 iOS / Android 上开启，桌面与编辑器关闭。
        /// 命令行 -potMobileCaps=1 可在桌面上强制打开（在 Mac 上验证移动端行为），-potMobileCaps=0 可关闭。
        /// </summary>
        public static bool MobileCaps = ReadMobileCaps();

        /// <summary>读取并折算 -potMobileCaps 开关，缺省按平台判断</summary>
        static bool ReadMobileCaps()
        {
            foreach (var arg in Environment.GetCommandLineArgs())
            {
                if (!arg.StartsWith("-potMobileCaps=", StringComparison.Ordinal)) continue;
                var v = arg.Substring("-potMobileCaps=".Length);
                if (v == "0" || v.Equals("false", StringComparison.OrdinalIgnoreCase)) return false;
                if (v == "1" || v.Equals("true", StringComparison.OrdinalIgnoreCase)) return true;
            }
            return Application.isMobilePlatform;
        }

        /// <summary>移动端是否用 SSAO：跟随 MobileCaps，命令行 -potMobileSsao=1/0 可单独覆盖</summary>
        public static bool MobileSsao = ReadMobileSsao();

        static bool ReadMobileSsao()
        {
            foreach (var arg in Environment.GetCommandLineArgs())
            {
                if (!arg.StartsWith("-potMobileSsao=", StringComparison.Ordinal)) continue;
                return arg.Substring("-potMobileSsao=".Length) != "0";
            }
            return !MobileCaps;
        }

        /// <summary>
        /// 移动端阴影级联上限：每多一级就多一遍带阴影的几何提交，4 级在高画质下是 App 比网页多画几遍场景的主要来源，
        /// 移动端收到 2 级。命令行 -potMobileCascades=4 可在真机上放开对比。
        /// </summary>
        public static int MobileCascades = ReadMobileCascades();

        static int ReadMobileCascades()
        {
            foreach (var arg in Environment.GetCommandLineArgs())
                if (arg.StartsWith("-potMobileCascades=", StringComparison.Ordinal)
                    && int.TryParse(arg.Substring("-potMobileCascades=".Length), out var v))
                    return Mathf.Clamp(v, 1, 4);
            return 2;
        }

        /// <summary>按画质档位与像素比上限设置 URP renderScale</summary>
        internal static void ApplyRenderScale()
        {
            var asset = GraphicsSettings.currentRenderPipeline as UniversalRenderPipelineAsset;
            if (asset == null) return;
            asset.renderScale = Mathf.Clamp(baseRenderScale * PixelRatioScale(), 0.25f, 2f);
        }

        /// <summary>级联数上限：移动端取 MobileCascades，桌面 4</summary>
        static int CascadeCap => MobileCaps ? Mathf.Min(MobileCascades, 4) : 4;

        /// <summary>
        /// 移动端 MSAA 上限（006 第 6.5 节）：高画质档在 smaa 之外又叠了 msaa 4，两者并存时只留 SMAA。
        /// MSAA 4x 让颜色与深度的带宽翻四倍，而 iOS 上片段通道本就接近满载，收益远小于开销。
        /// 命令行 -potMobileMsaa=4 可在真机上放开对比。
        /// </summary>
        public static int MobileMsaa = ReadMobileMsaa();

        static int ReadMobileMsaa()
        {
            foreach (var arg in Environment.GetCommandLineArgs())
                if (arg.StartsWith("-potMobileMsaa=", StringComparison.Ordinal)
                    && int.TryParse(arg.Substring("-potMobileMsaa=".Length), out var v))
                    return Mathf.Clamp(v, 1, 8);
            return 1;
        }

        /// <summary>MSAA 上限：移动端取 MobileMsaa，桌面不压</summary>
        static int MsaaCap => MobileCaps ? Mathf.Min(MobileMsaa, 8) : 8;

        /// <summary>
        /// 当前渲染配置的只读快照（JSON），用于 pot perf 与真机上确认画质上限是否真的生效：
        /// 级联数、renderScale、移动端上限开关、SSAO、生效的平面反射缩放与倒影贴图尺寸
        /// </summary>
        public static string RenderStats()
        {
            var asset = GraphicsSettings.currentRenderPipeline as UniversalRenderPipelineAsset;
            var sb = new StringBuilder(256);
            sb.Append("{\"mobileCaps\":").Append(MobileCaps ? "true" : "false");
            sb.Append(",\"ssao\":").Append(MobileSsao ? "true" : "false");
            sb.Append(",\"renderScale\":").Append(asset != null ? asset.renderScale.ToString("0.###", System.Globalization.CultureInfo.InvariantCulture) : "null");
            sb.Append(",\"shadowCascades\":").Append(asset != null ? asset.shadowCascadeCount.ToString() : "null");
            sb.Append(",\"msaa\":").Append(asset != null ? asset.msaaSampleCount.ToString() : "null");
            sb.Append(",\"postScene\":\"").Append(PotGfx.PostSceneCopy).Append('"');
            sb.Append(",\"planarScale\":").Append(EffectivePlanarScale.ToString("0.###", System.Globalization.CultureInfo.InvariantCulture));
            sb.Append(",\"planarRT\":");
            if (planarRT != null) sb.Append('"').Append(planarRT.width).Append('x').Append(planarRT.height).Append('"');
            else sb.Append("null");
            sb.Append(",\"planarEvery\":").Append(PlanarEvery);
            sb.Append(",\"planarRendered\":").Append(planarRendered);
            sb.Append(",\"planarSkipped\":").Append(planarSkipped);
            sb.Append('}');
            return sb.ToString();
        }

        /// <summary>启动时把 URP 资源里的级联数（默认 4）也压到移动端上限，游戏不下发 cascades 时同样生效</summary>
        static void ApplyMobileShadowCaps()
        {
            if (!MobileCaps) return;
            var asset = GraphicsSettings.currentRenderPipeline as UniversalRenderPipelineAsset;
            if (asset == null) return;
            if (asset.shadowCascadeCount > CascadeCap) asset.shadowCascadeCount = CascadeCap;
            if (asset.msaaSampleCount > MsaaCap) asset.msaaSampleCount = MsaaCap;
        }

        static void Quality(string json)
        {
            var cfg = new QualityCfg();
            JsonUtility.FromJsonOverwrite(json, cfg);
            var asset = GraphicsSettings.currentRenderPipeline as UniversalRenderPipelineAsset;
            if (asset == null) return;
            if (Has(cfg.renderScale))
            {
                baseRenderScale = Mathf.Clamp(cfg.renderScale, 0.25f, 2f);
                ApplyRenderScale();
            }
            if (Has(cfg.shadowDistance)) asset.shadowDistance = Mathf.Max(0, cfg.shadowDistance);
            if (cfg.msaa >= 0) asset.msaaSampleCount = Mathf.Min(cfg.msaa >= 8 ? 8 : cfg.msaa >= 4 ? 4 : cfg.msaa >= 2 ? 2 : 1, MsaaCap);
            if (cfg.hdr >= 0) asset.supportsHDR = cfg.hdr > 0;
            if (cfg.cascades > 0) asset.shadowCascadeCount = Mathf.Clamp(cfg.cascades, 1, CascadeCap);
            if (cfg.shadowResolution > 0)
            {
                var prop = typeof(UniversalRenderPipelineAsset).GetProperty("mainLightShadowmapResolution", BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic);
                var setter = prop != null ? prop.GetSetMethod(true) : null;
                if (setter != null) setter.Invoke(asset, new object[] { Mathf.ClosestPowerOfTwo(cfg.shadowResolution) });
                else
                {
                    var fi = typeof(UniversalRenderPipelineAsset).GetField("m_MainLightShadowmapResolution", BindingFlags.Instance | BindingFlags.NonPublic);
                    if (fi != null) fi.SetValue(asset, Enum.ToObject(fi.FieldType, Mathf.ClosestPowerOfTwo(cfg.shadowResolution)));
                }
            }
        }

        // ---------------- 文字转贴图 ----------------

        static Font font;
        static Material textMat;

        /// <summary>
        /// 把文字画进贴图（RenderTexture，带 mip），返回贴图 id（可用于 MatTexture）。
        /// {text, width, height, size, color, background, align, bold, x, y, letterSpacing}；text 中的 \n 换行。
        /// </summary>
        [Preserve]
        public static int TextTexture(string json)
        {
            var cfg = new TextCfg();
            JsonUtility.FromJsonOverwrite(json, cfg);
            if (font == null) font = PotFonts.Default(32);
            if (textMat == null) textMat = new Material(PotScene.LoadShader("pot/PotText", "UI/Default"));
            var style = cfg.bold > 0 ? FontStyle.Bold : FontStyle.Normal;
            var size = Mathf.Clamp(cfg.size, 4, 256);
            var text = cfg.text ?? "";
            font.RequestCharactersInTexture(text, size, style);
            var w = Mathf.Clamp(cfg.width, 4, 4096);
            var h = Mathf.Clamp(cfg.height, 4, 4096);
            var rt = new RenderTexture(w, h, 0, RenderTextureFormat.ARGB32, RenderTextureReadWrite.sRGB) { name = "PotText", useMipMap = true, autoGenerateMips = false, wrapMode = TextureWrapMode.Clamp, filterMode = FilterMode.Trilinear, anisoLevel = 4 };
            rt.Create();

            var lines = text.Split('\n');
            var lineH = size * 1.2f;
            var widths = new float[lines.Length];
            for (var li = 0; li < lines.Length; li++)
            {
                float lw = 0;
                foreach (var ch in lines[li])
                {
                    CharacterInfo ci;
                    if (font.GetCharacterInfo(ch, out ci, size, style)) lw += ci.advance + cfg.letterSpacing;
                }
                widths[li] = lw;
            }

            var prev = RenderTexture.active;
            RenderTexture.active = rt;
            var bg = Col(cfg.background, new Color(0, 0, 0, 0));
            GL.Clear(true, true, QualitySettings.activeColorSpace == ColorSpace.Linear ? bg.linear : bg);
            textMat.mainTexture = font.material.mainTexture;
            textMat.SetPass(0);
            var flip = SystemInfo.graphicsUVStartsAtTop ? -1f : 1f;
            var fc = Col(cfg.color, Color.white);
            var lc = QualitySettings.activeColorSpace == ColorSpace.Linear ? fc.linear : fc;
            lc.a = fc.a;
            GL.PushMatrix();
            GL.LoadIdentity();
            GL.Begin(GL.QUADS);
            GL.Color(lc);
            var totalH = lineH * lines.Length;
            var top = Has(cfg.y) ? cfg.y : (h + totalH) * 0.5f;
            for (var li = 0; li < lines.Length; li++)
            {
                var baseline = top - (li + 1) * lineH + (lineH - size) * 0.5f + size * 0.2f;
                float pen;
                if (Has(cfg.x)) pen = cfg.x;
                else pen = cfg.align == 0 ? size * 0.25f : cfg.align == 2 ? w - widths[li] - size * 0.25f : (w - widths[li]) * 0.5f;
                foreach (var ch in lines[li])
                {
                    CharacterInfo ci;
                    if (!font.GetCharacterInfo(ch, out ci, size, style)) continue;
                    var x0 = pen + ci.minX; var x1 = pen + ci.maxX;
                    var y0 = baseline + ci.minY; var y1 = baseline + ci.maxY;
                    Vert(ci.uvBottomLeft, x0, y0, w, h, flip);
                    Vert(ci.uvTopLeft, x0, y1, w, h, flip);
                    Vert(ci.uvTopRight, x1, y1, w, h, flip);
                    Vert(ci.uvBottomRight, x1, y0, w, h, flip);
                    pen += ci.advance + cfg.letterSpacing;
                }
            }
            GL.End();
            GL.PopMatrix();
            RenderTexture.active = prev;
            rt.GenerateMips();
            return PotScene.RegisterTexture(rt);
        }

        static void Vert(Vector2 uv, float x, float y, int w, int h, float flip)
        {
            GL.TexCoord2(uv.x, uv.y);
            GL.Vertex3(x / w * 2 - 1, (y / h * 2 - 1) * flip, 0);
        }

        // ---------------- Canvas 2D 文字栅格化 ----------------

        static readonly System.Collections.Generic.Dictionary<string, Font> canvasFonts = new System.Collections.Generic.Dictionary<string, Font>();
        static Texture2D canvasRead;

        /// <summary>
        /// 一行文字栅格化为 alpha 位图（给 JS 端软件 Canvas 合成用）。families 为逗号分隔的系统字体名；style bit0 粗体 bit1 斜体。
        /// 返回 Float32 头 [w, h, ox(笔起点 x), base(基线距顶), advance, ascent, descent, 0] + w*h 字节 alpha（行从上到下）。
        /// </summary>
        [Preserve]
        public static Puerts.ArrayBuffer CanvasText(string text, string families, int size, int style)
        {
            text = (text ?? "").Replace("\n", " ");
            size = Mathf.Clamp(size, 1, 512);
            families = string.IsNullOrEmpty(families) ? "Microsoft YaHei,Arial" : families;
            if (!canvasFonts.TryGetValue(families, out var f) || f == null)
            {
                f = PotFonts.ForFamilies(families, 32);
                canvasFonts[families] = f;
            }
            if (textMat == null) textMat = new Material(PotScene.LoadShader("pot/PotText", "UI/Default"));
            var fs = (style & 3) == 3 ? FontStyle.BoldAndItalic : (style & 1) != 0 ? FontStyle.Bold : (style & 2) != 0 ? FontStyle.Italic : FontStyle.Normal;
            f.RequestCharactersInTexture(text, size, fs);

            float pen = 0, minX = 0, maxX = 0, minY = 0, maxY = 0;
            var any = false;
            foreach (var ch in text)
            {
                if (!f.GetCharacterInfo(ch, out var ci, size, fs)) continue;
                if (ci.maxX > ci.minX && ci.maxY > ci.minY)
                {
                    if (!any) { minX = pen + ci.minX; maxX = pen + ci.maxX; minY = ci.minY; maxY = ci.maxY; any = true; }
                    else
                    {
                        minX = Mathf.Min(minX, pen + ci.minX); maxX = Mathf.Max(maxX, pen + ci.maxX);
                        minY = Mathf.Min(minY, ci.minY); maxY = Mathf.Max(maxY, ci.maxY);
                    }
                }
                pen += ci.advance;
            }
            var ascent = f.fontSize > 0 && f.ascent > 0 ? f.ascent * size / f.fontSize : size * 0.8f;
            if (ascent > size * 1.2f || ascent < size * 0.5f) ascent = size * 0.8f;
            var descent = Mathf.Max(size * 1.0f - ascent, size * 0.15f);
            const int pad = 2;
            int w = 0, h = 0, ox = 0, by = 0;
            if (any)
            {
                ox = pad - Mathf.FloorToInt(minX);
                by = pad - Mathf.FloorToInt(minY);
                w = Mathf.Clamp(Mathf.CeilToInt(maxX) + ox + pad, 1, 4096);
                h = Mathf.Clamp(Mathf.CeilToInt(maxY) + by + pad, 1, 1024);
            }
            var bytes = new byte[32 + w * h];
            var header = new float[] { w, h, ox, h - by, pen, ascent, descent, 0 };
            System.Buffer.BlockCopy(header, 0, bytes, 0, 32);
            if (!any) return new Puerts.ArrayBuffer(bytes);

            var rt = RenderTexture.GetTemporary(w, h, 0, RenderTextureFormat.ARGB32, RenderTextureReadWrite.Linear);
            var prev = RenderTexture.active;
            RenderTexture.active = rt;
            GL.Clear(true, true, Color.clear);
            textMat.mainTexture = f.material.mainTexture;
            textMat.SetPass(0);
            var flip = SystemInfo.graphicsUVStartsAtTop ? -1f : 1f;
            GL.PushMatrix();
            GL.LoadIdentity();
            GL.Begin(GL.QUADS);
            GL.Color(Color.white);
            float p = ox;
            foreach (var ch in text)
            {
                if (!f.GetCharacterInfo(ch, out var ci, size, fs)) continue;
                float x0 = p + ci.minX, x1 = p + ci.maxX, y0 = by + ci.minY, y1 = by + ci.maxY;
                Vert(ci.uvBottomLeft, x0, y0, w, h, flip);
                Vert(ci.uvTopLeft, x0, y1, w, h, flip);
                Vert(ci.uvTopRight, x1, y1, w, h, flip);
                Vert(ci.uvBottomRight, x1, y0, w, h, flip);
                p += ci.advance;
            }
            GL.End();
            GL.PopMatrix();

            if (canvasRead == null || canvasRead.width < w || canvasRead.height < h)
            {
                if (canvasRead != null) Object.Destroy(canvasRead);
                canvasRead = new Texture2D(Mathf.Max(w, 256), Mathf.Max(h, 64), TextureFormat.RGBA32, false, true);
            }
            canvasRead.ReadPixels(new Rect(0, 0, w, h), 0, 0, false);
            canvasRead.Apply(false);
            RenderTexture.active = prev;
            RenderTexture.ReleaseTemporary(rt);

            var px = canvasRead.GetPixels32();
            var cw = canvasRead.width;
            for (var y = 0; y < h; y++)
            {
                var src = (h - 1 - y) * cw; // ReadPixels 行 0 在底部
                var dst = 32 + y * w;
                for (var x = 0; x < w; x++)
                {
                    var c = px[src + x];
                    bytes[dst + x] = (byte)Mathf.Min(c.a, c.r);
                }
            }
            return new Puerts.ArrayBuffer(bytes);
        }

        // ---------------- 每帧驱动 ----------------

        static void SyncSun()
        {
            var sun = RenderSettings.sun;
            if (sun == null || !sun.isActiveAndEnabled)
            {
                sun = null;
                foreach (var l in Object.FindObjectsOfType<Light>())
                    if (l.type == LightType.Directional && l.isActiveAndEnabled) { sun = l; break; }
            }
            if (sun == null)
            {
                Shader.SetGlobalVector("_PotSunDir", new Vector4(0, 1, 0, 0));
                Shader.SetGlobalVector("_PotSunColor", Vector4.zero);
                return;
            }
            var d = -sun.transform.forward;
            Shader.SetGlobalVector("_PotSunDir", new Vector4(d.x, d.y, d.z, 0));
            var c = sun.color.linear * sun.intensity;
            Shader.SetGlobalVector("_PotSunColor", new Vector4(c.r, c.g, c.b, 1));
        }

        internal static void LateTick()
        {
            SyncSun();
            UpdatePlanar();
            if (probeDelay >= 0)
            {
                if (probeDelay == 0) DoRefresh();
                probeDelay--;
            }
        }

        internal static void ResetGlobals()
        {
            baseRenderScale = 1f;
            ApplyRenderScale();
            ApplyMobileShadowCaps();
            Shader.SetGlobalFloat("_PotFogHeight", 0);
            Shader.SetGlobalFloat("_PotFogBase", 0);
            Shader.SetGlobalFloat("_PotFogSun", 0);
            Shader.SetGlobalFloat("_PotWetness", 0);
            Shader.SetGlobalFloat("_PotPuddles", 0);
            Shader.SetGlobalFloat("_PotRain", 0);
            Shader.SetGlobalFloat("_PotPlanarOn", 0);
            Shader.SetGlobalFloat("_PotPlanarHeight", 0);
            Shader.SetGlobalTexture("_PotPlanarTex", Texture2D.blackTexture);
        }

        /// <summary>冷重启：销毁所有渲染对象并复位全局量</summary>
        public static void Clear()
        {
            if (volume != null) Object.Destroy(volume.gameObject);
            volume = null;
            if (profile != null) Object.Destroy(profile);
            profile = null;
            if (probe != null) Object.Destroy(probe.gameObject);
            probe = null;
            probeDelay = -1;
            skyAmbient = false;
            RenderSettings.skybox = null;
            DestroyPlanar();
            PotGfx.Clear();
            Ssao(1.6f, float.NaN, float.NaN);
            var cam = PotScene.Camera;
            if (cam != null)
            {
                var data = cam.GetUniversalAdditionalCameraData();
                data.renderPostProcessing = false;
                data.antialiasing = AntialiasingMode.None;
            }
            ResetGlobals();
        }
    }
}
