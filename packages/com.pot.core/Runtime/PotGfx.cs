using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Unity.Collections;
using UnityEngine;
using UnityEngine.Experimental.Rendering;
using UnityEngine.Rendering;
using UnityEngine.Rendering.Universal;
using UnityEngine.Scripting;
#if UNITY_6000_0_OR_NEWER
using UnityEngine.Rendering.RenderGraphModule;
#endif

namespace Pot
{
    /// <summary>
    /// 运行时着色器：游戏提供 GLSL ES 源码，原生插件 pot_gfx 在运行时编译（glslang → SPIR-V → SPIRV-Cross → 原生 API），
    /// 在 URP 的不透明/透明阶段之后按对象绘制。Runner 不需要为新材质重建。
    /// 统一变量按反射信息（std140 偏移）打包；内置量见 BuiltinNames。
    /// </summary>
    [Preserve]
    public static class PotGfx
    {
#if (UNITY_WEBGL || UNITY_IOS) && !UNITY_EDITOR
        // WebGL / iOS 没有动态库：插件静态链接进可执行文件（WebGL 由 emscripten 编译源码，iOS 为 Plugins/iOS/libpot_gfx.a），渲染插件要自己注册
        const string Dll = "__Internal";
        [DllImport(Dll)] static extern void PotGfx_RegisterPlugin();
#else
        const string Dll = "pot_gfx";
#endif

        [DllImport(Dll)] static extern IntPtr PotGfx_Backend();
        [DllImport(Dll)] static extern int PotGfx_Create(byte[] vs, byte[] fs);
        [DllImport(Dll)] static extern IntPtr PotGfx_Info();
        [DllImport(Dll)] static extern IntPtr PotGfx_Translate(byte[] vs, byte[] fs);
        [DllImport(Dll)] static extern void PotGfx_Destroy(int id);
        [DllImport(Dll)] static extern int PotGfx_Submit(byte[] data, int len);
        [DllImport(Dll)] static extern IntPtr PotGfx_RenderEvent();
        [DllImport(Dll)] static extern void PotGfx_SetCacheDir(byte[] dir);
        [DllImport(Dll)] static extern int PotGfx_CacheHits();
        [DllImport(Dll)] static extern int PotGfx_CacheMisses();

        /// <summary>着色器编译缓存目录（persistentDataPath/cache/shaders）；按源码内容 hash 存编译产物，第二次打开跳过编译</summary>
        public static string CacheDir { get { return System.IO.Path.Combine(Application.persistentDataPath, "cache", "shaders"); } }

        /// <summary>本进程着色器缓存命中/未命中次数（"命中/总数"）；插件过旧不支持时返回空串</summary>
        [Preserve]
        public static string CacheInfo()
        {
            if (Check() != null) return "";
            try { return PotGfx_CacheHits() + "/" + (PotGfx_CacheHits() + PotGfx_CacheMisses()); }
            catch (Exception) { return ""; }
        }

        // flags 位（与 native/pot_gfx/src/backend.h 一致）
        const int F_CullMask = 3;
        const int F_DepthWrite = 1 << 2;
        const int F_BlendShift = 3;
        const int F_FrontCCW = 1 << 5;
        const int F_ReversedZ = 1 << 6;
        const int F_NoDepthTest = 1 << 7;
        /// <summary>仅 C# 使用：不做视锥剔除（顶点着色器重算位置时，网格包围盒不可信）</summary>
        const int F_NoFrustumCull = 1 << 8;
        /// <summary>仅 C# 使用：由 Unity 渲染器把网格写进深度预渲染（_CameraDepthTexture、SSAO 的深度法线），颜色仍由 pot_gfx 画</summary>
        const int F_SceneDepth = 1 << 9;
        /// <summary>深度偏移：bit16-23 int8 factor，bit24-31 int8 units（同 glPolygonOffset，负数朝相机）</summary>
        const int F_OffsetMask = unchecked((int)0xFFFF0000);
        /// <summary>JS 传入的 flags 只占低 5 位（剔除、写深度、混合）、bit7（关深度测试）与高 16 位（深度偏移）</summary>
        const int F_UserMask = F_CullMask | F_DepthWrite | (3 << F_BlendShift) | F_NoDepthTest | F_OffsetMask;

        static bool? available;
        static string backendName = "";

        static byte[] Utf8(string s)
        {
            var n = Encoding.UTF8.GetByteCount(s ?? "");
            var b = new byte[n + 1];
            Encoding.UTF8.GetBytes(s ?? "", 0, (s ?? "").Length, b, 0);
            return b;
        }

        static string Str(IntPtr p)
        {
            return p == IntPtr.Zero ? "" : (Marshal.PtrToStringUTF8(p) ?? "");
        }

        /// <summary>原生插件是否可用；不可用时返回原因</summary>
        static string Check()
        {
            if (available == null)
            {
                try
                {
#if (UNITY_WEBGL || UNITY_IOS) && !UNITY_EDITOR
                    PotGfx_RegisterPlugin();
#endif
                    backendName = Str(PotGfx_Backend());
                    available = true;
                    try { PotGfx_SetCacheDir(Utf8(CacheDir)); }
                    catch (Exception e) { Debug.LogWarning("[pot] pot_gfx 不支持编译缓存（插件过旧？）：" + e.Message); }
                }
                catch (Exception e)
                {
                    Debug.LogWarning("[pot] 加载 pot_gfx 失败：" + e.Message);
                    available = false;
                }
            }
            if (available == false) return "Runner 未包含 pot_gfx 原生插件";
            if (string.IsNullOrEmpty(backendName)) return "当前图形 API（" + SystemInfo.graphicsDeviceType + "）不支持运行时着色器，目前支持 D3D11、Metal、WebGL2（GLES3）";
            return null;
        }

        /// <summary>后端名（d3d11 / metal / gles3）；不可用时返回空串</summary>
        [Preserve]
        public static string Backend()
        {
            return Check() == null ? backendName : "";
        }

        /// <summary>运行时着色器不可用的原因；可用时返回空串</summary>
        [Preserve]
        public static string Unsupported()
        {
            return Check() ?? "";
        }

        // ---------------- 程序 ----------------

        [Serializable] class ReflMember { public string name; public int offset; public string @base; public int vec; public int cols; public int array; public int arrayStride; public int matrixStride; }
        [Serializable] class ReflTex { public string name; public int slot; }
        [Serializable] class ReflStage { public int size; public ReflMember[] members; public ReflTex[] textures; }
        [Serializable] class Refl { public ReflStage vs; public ReflStage fs; }

        class GpuProgram
        {
            public int id;
            public string vsSource, fsSource;
            public ReflStage vs, fs;
            public readonly Dictionary<string, int> textures = new Dictionary<string, int>();
            // location 5-15：自定义顶点属性 / 实例属性的名字（null 表示未声明）
            public readonly string[] inputs = new string[AttrCount];
            public readonly bool[] instanced = new bool[AttrCount];
        }

        const int AttrCount = 16, BuiltinAttrs = 5, AF_Instance = 0x100;

        // 运行时预置代码生成的声明：layout(location = N) in TYPE name; 行尾 // pot:instance 表示实例属性
        static readonly System.Text.RegularExpressions.Regex inputDecl = new System.Text.RegularExpressions.Regex(
            @"layout\s*\(\s*location\s*=\s*(\d+)\s*\)\s*in\s+\w+\s+(\w+)\s*;[ \t]*(//\s*pot:instance)?");

        static void ParseInputs(GpuProgram p)
        {
            foreach (System.Text.RegularExpressions.Match m in inputDecl.Matches(p.vsSource ?? ""))
            {
                var loc = int.Parse(m.Groups[1].Value);
                if (loc < BuiltinAttrs || loc >= AttrCount) continue;
                p.inputs[loc] = m.Groups[2].Value;
                p.instanced[loc] = m.Groups[3].Success;
            }
        }

        static readonly Dictionary<string, GpuProgram> programs = new Dictionary<string, GpuProgram>();

        /// <summary>
        /// 编译并注册程序（同名替换）。成功返回空串；失败返回错误信息，旧程序保持不变（热重载出错时画面不丢）。
        /// 同名程序的两段源码都没变时直接复用，不重新编译（热重载时绝大多数着色器没改）。
        /// </summary>
        [Preserve]
        public static string Program(string name, string vs, string fs)
        {
            var why = Check();
            if (why != null) return why;
            GpuProgram same;
            if (programs.TryGetValue(name, out same) && string.Equals(same.vsSource, vs, StringComparison.Ordinal) && string.Equals(same.fsSource, fs, StringComparison.Ordinal)) return "";
            var id = PotGfx_Create(Utf8(vs), Utf8(fs));
            var info = Str(PotGfx_Info());
            if (id == 0) return string.IsNullOrEmpty(info) ? "着色器编译失败" : info;
            var refl = JsonUtility.FromJson<Refl>(info);
            var p = new GpuProgram { id = id, vsSource = vs, fsSource = fs, vs = refl.vs ?? new ReflStage(), fs = refl.fs ?? new ReflStage() };
            AddTextures(p, p.vs);
            AddTextures(p, p.fs);
            ParseInputs(p);
            GpuProgram old;
            if (programs.TryGetValue(name, out old)) PotGfx_Destroy(old.id);
            programs[name] = p;
            return "";
        }

        static void AddTextures(GpuProgram p, ReflStage s)
        {
            if (s.textures == null) return;
            foreach (var t in s.textures) p.textures[t.name] = t.slot;
        }

        /// <summary>只转译不创建，返回目标语言源码或错误（调试用）</summary>
        [Preserve]
        public static string Translate(string vs, string fs)
        {
            var why = Check();
            if (why != null) return why;
            return Str(PotGfx_Translate(Utf8(vs), Utf8(fs)));
        }

        [Preserve]
        public static void DestroyProgram(string name)
        {
            GpuProgram p;
            if (!programs.TryGetValue(name, out p)) return;
            programs.Remove(name);
            if (available == true) PotGfx_Destroy(p.id);
        }

        // ---------------- 对象绑定 ----------------

        class Binding
        {
            public int obj;
            public string program;
            public int flags;
            public int queue;
            public bool shadows;
            public bool noFrustumCull;
            public bool sceneDepth;
            public readonly Dictionary<string, float[]> uniforms = new Dictionary<string, float[]>();
            public readonly Dictionary<string, int> textures = new Dictionary<string, int>();
            // 实例缓冲（entity.instances）：交错的 Float32，每实例 instStride 字节；instNames/instOffsets/instSizes 为布局
            public GraphicsBuffer instBuf;
            public int instCount, instStride, instCapacity;
            public string[] instNames;
            public int[] instOffsets, instSizes;
            public float[] instScratch;

            public void ReleaseInstances()
            {
                if (instBuf != null) instBuf.Release();
                instBuf = null;
                instCount = instStride = instCapacity = 0;
                instNames = null; instOffsets = instSizes = null; instScratch = null;
            }
        }

        static readonly Dictionary<int, Binding> bindings = new Dictionary<int, Binding>();
        static readonly HashSet<Mesh> uploaded = new HashSet<Mesh>();

        /// <summary>
        /// 让对象用运行时着色器绘制。program 为空串表示解除（恢复普通材质）。
        /// flags：bit0-1 剔除（0 背面 1 正面 2 不剔除）、bit2 写深度、bit3-4 混合（0 无 1 alpha 2 叠加 3 预乘）、bit7 关深度测试、bit8 不做视锥剔除、bit9 网格写进深度预渲染（sceneDepth）、bit16-23 / bit24-31 深度偏移 factor / units（int8）。
        /// queue：0 不透明之后，1 透明之后（由远到近）。shadows：1 仍用网格投射阴影。
        /// </summary>
        [Preserve]
        public static void Bind(int id, string program, int flags, int queue, int shadows)
        {
            var go = PotScene.GetObject(id);
            var r = go != null ? go.GetComponent<Renderer>() : null;
            if (string.IsNullOrEmpty(program))
            {
                Binding old;
                if (bindings.TryGetValue(id, out old))
                {
                    old.ReleaseInstances();
                    bindings.Remove(id);
                    if (r != null)
                    {
                        RestoreMaterials(r);
                        r.forceRenderingOff = false;
                        r.shadowCastingMode = ShadowCastingMode.On;
                    }
                }
                return;
            }
            Binding b;
            if (!bindings.TryGetValue(id, out b)) bindings[id] = b = new Binding { obj = id };
            b.program = program;
            b.flags = flags & F_UserMask;
            b.noFrustumCull = (flags & F_NoFrustumCull) != 0;
            b.sceneDepth = (flags & F_SceneDepth) != 0;
            b.queue = queue;
            b.shadows = shadows != 0;
            ApplyRenderer(b, r);
            var mf = go != null ? go.GetComponent<MeshFilter>() : null;
            if (mf != null && mf.sharedMesh != null && uploaded.Add(mf.sharedMesh)) { mf.sharedMesh.UploadMeshData(false); ForgetMesh(mf.sharedMesh); }
        }

        /// <summary>
        /// 正常绘制由 pot_gfx 完成，Unity 渲染器只留作：投射阴影；sceneDepth 时还参与深度预渲染（DepthOnly / DepthNormals），
        /// 让 _CameraDepthTexture、SSAO 和后处理的 depth 看得到 gfx 物体。做法是换成关掉前向 pass 的材质副本（保留贴图与 alpha 裁剪）。
        /// 实例化绘制时网格只有一份，阴影与深度一律关闭
        /// </summary>
        static void ApplyRenderer(Binding b, Renderer r)
        {
            if (r == null) return;
            if (b.instCount == 0 && b.sceneDepth)
            {
                SetDepthMaterials(r);
                r.forceRenderingOff = false;
                r.shadowCastingMode = b.shadows ? ShadowCastingMode.On : ShadowCastingMode.Off;
                return;
            }
            RestoreMaterials(r);
            if (b.shadows && b.instCount == 0)
            {
                r.forceRenderingOff = false;
                r.shadowCastingMode = ShadowCastingMode.ShadowsOnly;
            }
            else r.forceRenderingOff = true;
        }

        /// <summary>原材质 → 只剩阴影与深度 pass 的副本（按材质共享）；反查表用于恢复</summary>
        static readonly Dictionary<Material, Material> depthMats = new Dictionary<Material, Material>();
        static readonly Dictionary<Material, Material> depthMatSource = new Dictionary<Material, Material>();

        /// <summary>
        /// 阴影/深度副本。前向 pass 关掉，剔除一律改成不剔除：模型里大量部件是单面或开放壳
        /// （集装箱壁、雨棚），镜像或翻面后某个视角下只剩背面，若沿用基础材质的剔除，阴影 pass 里整面壁
        /// 会被丢掉，地面就从本该是影子的地方漏出阳光，表现为明暗相间的条纹。深度 pass 只写深度，
        /// 两面都写才是水密的，代价是这些物体的阴影三角形数翻倍。
        /// </summary>
        static Material DepthMaterial(Material m)
        {
            if (m == null || depthMatSource.ContainsKey(m)) return m;
            Material d;
            if (depthMats.TryGetValue(m, out d) && d != null) return d;
            d = new Material(m) { name = m.name + " (pot depth)" };
            d.SetShaderPassEnabled("UniversalForward", false);
            d.SetShaderPassEnabled("UniversalForwardOnly", false);
            d.SetShaderPassEnabled("SRPDefaultUnlit", false);
            if (d.HasProperty("_Cull")) d.SetFloat("_Cull", 0f);
            depthMats[m] = d;
            depthMatSource[d] = m;
            return d;
        }

        static void SetDepthMaterials(Renderer r)
        {
            var mats = r.sharedMaterials;
            var changed = false;
            for (var i = 0; i < mats.Length; i++)
            {
                var d = DepthMaterial(mats[i]);
                if (d != mats[i]) { mats[i] = d; changed = true; }
            }
            if (changed) r.sharedMaterials = mats;
        }

        /// <summary>把深度材质副本换回原材质（解除绑定、改材质模式前调用）</summary>
        internal static void RestoreMaterials(Renderer r)
        {
            if (r == null || depthMatSource.Count == 0) return;
            var mats = r.sharedMaterials;
            var changed = false;
            for (var i = 0; i < mats.Length; i++)
            {
                Material src;
                if (mats[i] != null && depthMatSource.TryGetValue(mats[i], out src)) { mats[i] = src; changed = true; }
            }
            if (changed) r.sharedMaterials = mats;
        }

        /// <summary>材质被外部改动（material() 换模式、开关阴影）后，按绑定重新套用渲染器状态</summary>
        internal static void Reapply(int id, Renderer r)
        {
            Binding b;
            if (r != null && bindings.TryGetValue(id, out b)) ApplyRenderer(b, r);
        }

        /// <summary>
        /// 设置实例缓冲（先 Bind）：layout 为 "名字:分量数;..."（分量 1-4，按顺序交错），data 为 count 个实例的 Float32。
        /// 着色器里用 // pot:instance 标记的同名输入（gfx.shader 的 instanced）每实例读一次；count 为 0 时释放，恢复单次绘制。
        /// 成功返回空串，否则返回错误。
        /// </summary>
        [Preserve]
        public static string Instances(int id, int count, string layout, Puerts.ArrayBuffer data)
        {
            Binding b;
            if (!bindings.TryGetValue(id, out b)) return "实体没有绑定运行时着色器，先调用 shader()";
            var go = PotScene.GetObject(id);
            var r = go != null ? go.GetComponent<Renderer>() : null;
            if (count <= 0)
            {
                b.ReleaseInstances();
                ApplyRenderer(b, r);
                return "";
            }
            var parts = (layout ?? "").Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length == 0 || parts.Length > AttrCount - BuiltinAttrs) return "实例布局应有 1 到 " + (AttrCount - BuiltinAttrs) + " 项：" + layout;
            var names = new string[parts.Length];
            var offsets = new int[parts.Length];
            var sizes = new int[parts.Length];
            var floats = 0;
            for (var i = 0; i < parts.Length; i++)
            {
                var kv = parts[i].Split(':');
                int size;
                if (kv.Length != 2 || kv[0].Length == 0 || !int.TryParse(kv[1], out size) || size < 1 || size > 4) return "实例布局项无效：" + parts[i];
                names[i] = kv[0]; offsets[i] = floats * 4; sizes[i] = size;
                floats += size;
            }
            var total = floats * count;
            if (data == null || data.Bytes == null || data.Count < total * 4) return "实例数据长度不足：需要 " + total + " 个 float";
            if (b.instBuf == null || b.instCapacity < total)
            {
                if (b.instBuf != null) b.instBuf.Release();
                b.instCapacity = Mathf.NextPowerOfTwo(Mathf.Max(total, 64));
                b.instBuf = new GraphicsBuffer(GraphicsBuffer.Target.Vertex, b.instCapacity, 4) { name = "pot_instances" };
                b.instScratch = new float[b.instCapacity];
            }
            Buffer.BlockCopy(data.Bytes, 0, b.instScratch, 0, total * 4);
            b.instBuf.SetData(b.instScratch, 0, 0, total);
            var was = b.instCount;
            b.instCount = count;
            b.instStride = floats * 4;
            b.instNames = names; b.instOffsets = offsets; b.instSizes = sizes;
            if (was == 0) ApplyRenderer(b, r);
            return "";
        }

        /// <summary>设置标量或向量统一变量（n 为分量数 1-4）</summary>
        [Preserve]
        public static void Uniform(int id, string name, int n, float x, float y, float z, float w)
        {
            var b = Find(id);
            if (b == null) return;
            float[] v;
            if (!b.uniforms.TryGetValue(name, out v) || v.Length != 4) b.uniforms[name] = v = new float[4];
            v[0] = x; v[1] = y; v[2] = z; v[3] = w;
        }

        /// <summary>设置矩阵或数组统一变量：Float32 数据，矩阵按列主序（与 GLSL、three.js 相同）</summary>
        [Preserve]
        public static void UniformArray(int id, string name, Puerts.ArrayBuffer data)
        {
            var b = Find(id);
            if (b == null || data == null || data.Bytes == null) return;
            var f = new float[data.Count / 4];
            Buffer.BlockCopy(data.Bytes, 0, f, 0, f.Length * 4);
            b.uniforms[name] = f;
        }

        /// <summary>绑定贴图（pot 贴图 id，0 表示解除）。采样方式取贴图自身的 wrap/filter/aniso</summary>
        [Preserve]
        public static void Texture(int id, string name, int tex)
        {
            var b = Find(id);
            if (b == null) return;
            if (tex == 0) b.textures.Remove(name);
            else b.textures[name] = tex;
        }

        /// <summary>冷重启：释放全部程序与绑定</summary>
        internal static void Clear()
        {
            ReleasePost();
            if (available == true)
                foreach (var p in programs.Values) PotGfx_Destroy(p.id);
            programs.Clear();
            foreach (var b in bindings.Values) b.ReleaseInstances();
            bindings.Clear();
            bakes.Clear();
            uploaded.Clear();
        }

        // ---------------- URP 接入 ----------------
        // URP 14（Unity 2022.3）走 Execute(ref RenderingData)；Unity 6 的 URP 17 移除了这套接口，
        // 改走 RenderGraph：录制时从 frameData 取相机/光源/阴影数据，执行时再解析出贴图。
        // 两条路径都整理成 FrameIn，打包与后处理代码共用。

        /// <summary>打包与后处理需要的每相机输入</summary>
        sealed class FrameIn
        {
            public Camera camera;
            public bool flipped;
            public float maxShadowDistance;
            public RenderTextureDescriptor desc;
            public int mainLightIndex;
            public NativeArray<VisibleLight> visibleLights;
            public CullingResults cull;
#if UNITY_6000_0_OR_NEWER
            public UniversalShadowData shadow;
#else
            public ShadowData shadow;
#endif
            public Texture shadowMap;
            public Texture depth;
            public RenderTargetIdentifier color;
            /// <summary>相机颜色附件本身（URP 14 取 cameraColorTargetHandle.rt；直接画到后备缓冲或 RenderGraph 路径为 null）</summary>
            public RenderTexture colorRt;
            /// <summary>本相机的渲染器（URP 14 路径；交换颜色双缓冲用）</summary>
            public ScriptableRenderer renderer;
        }

#if UNITY_6000_0_OR_NEWER
        static void FillFrameIn(FrameIn f, ContextContainer frameData)
        {
            var cd = frameData.Get<UniversalCameraData>();
            var ld = frameData.Get<UniversalLightData>();
            var res = frameData.Get<UniversalResourceData>();
            f.camera = cd.camera;
            // 与 URP 14 的 CameraData.IsCameraProjectionMatrixFlipped 一致：非 GL 平台渲染到贴图时翻转
            f.flipped = SystemInfo.graphicsUVStartsAtTop &&
                        (cd.cameraType == CameraType.SceneView || cd.targetTexture != null || !res.isActiveTargetBackBuffer);
            f.maxShadowDistance = cd.maxShadowDistance;
            f.desc = cd.cameraTargetDescriptor;
            f.mainLightIndex = ld.mainLightIndex;
            f.visibleLights = ld.visibleLights;
            f.cull = frameData.Get<UniversalRenderingData>().cullResults;
            f.shadow = frameData.Get<UniversalShadowData>();
            f.shadowMap = null;
            f.depth = null;
            f.color = default;
            f.colorRt = null;
            f.renderer = null;
        }
#else
        static void FillFrameIn(FrameIn f, ref RenderingData rd)
        {
            ref var cd = ref rd.cameraData;
            f.camera = cd.camera;
            f.flipped = cd.IsCameraProjectionMatrixFlipped();
            f.maxShadowDistance = cd.maxShadowDistance;
            f.desc = cd.cameraTargetDescriptor;
            f.mainLightIndex = rd.lightData.mainLightIndex;
            f.visibleLights = rd.lightData.visibleLights;
            f.cull = rd.cullResults;
            f.shadow = rd.shadowData;
            f.shadowMap = MainShadowMap(cd.renderer);
            f.depth = CameraDepthTexture(cd.renderer);
            f.color = cd.renderer.cameraColorTargetHandle.nameID;
            f.colorRt = cd.renderer.cameraColorTargetHandle.rt;
            f.renderer = cd.renderer;
        }

        /// <summary>
        /// 本相机的 _CameraDepthTexture。不能用 Shader.GetGlobalTexture：URP 用命令缓冲设置全局纹理，Execute 时 CPU 侧的全局值
        /// 还是上一个提交的相机（平面反射相机）的，后处理和 pot_SceneDepth 会读到倒影的深度。URP 14 没有公开接口，按字段名反射取
        /// </summary>
        static readonly System.Reflection.FieldInfo depthTexField =
            typeof(UniversalRenderer).GetField("m_DepthTexture", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);

        static Texture CameraDepthTexture(ScriptableRenderer renderer)
        {
            if (depthTexField != null && renderer is UniversalRenderer ur)
            {
                var h = depthTexField.GetValue(ur) as RTHandle;
                if (h != null && h.rt != null) return h.rt;
            }
            return Shader.GetGlobalTexture(depthTexId);
        }

        /// <summary>
        /// 本相机的主光阴影图。与深度同理不能读 _MainLightShadowmapTexture 的全局值：上一个提交的相机若是不画阴影的平面反射相机
        /// （移动端，006 第 6.8 节），全局值是 URP 的 1×1 空阴影图，gfx 物体整片失去阴影；倒影隔帧渲染时就成了隔帧闪烁。
        /// 主相机与反射相机共用同一个 UniversalRenderer，其 MainLightShadowCasterPass 的阴影图 RTHandle 在本相机执行时就是本相机写的那张
        /// </summary>
        static readonly System.Reflection.FieldInfo shadowPassField =
            typeof(UniversalRenderer).GetField("m_MainLightShadowCasterPass", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);
        static readonly System.Reflection.FieldInfo shadowTexField =
            typeof(UnityEngine.Rendering.Universal.Internal.MainLightShadowCasterPass).GetField("m_MainLightShadowmapTexture", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);

        static Texture MainShadowMap(ScriptableRenderer renderer)
        {
            if (shadowPassField != null && shadowTexField != null && renderer is UniversalRenderer ur)
            {
                var pass = shadowPassField.GetValue(ur);
                var h = pass != null ? shadowTexField.GetValue(pass) as RTHandle : null;
                if (h != null && h.rt != null) return h.rt;
            }
            return Shader.GetGlobalTexture(shadowMapId);
        }
#endif

        class GfxPass : ScriptableRenderPass
        {
            readonly int queue;
            /// <summary>平面反射相机用：不要求 URP 生成深度纹理，pot_SceneDepth 视为无限远</summary>
            readonly bool planar;
            readonly FrameIn frameIn = new FrameIn();

            public GfxPass(int queue, RenderPassEvent evt, bool planar = false)
            {
                this.queue = queue;
                this.planar = planar;
                renderPassEvent = evt;
#if !UNITY_6000_0_OR_NEWER
                // 不设置时 Profiler 里显示为 Unnamed_ScriptableRenderPass（Unity 6 用 AddUnsafePass 的名字）
                profilingSampler = new ProfilingSampler((planar ? "PotGfx.Planar." : "PotGfx.") + (queue == 0 ? "Opaque" : "Transparent"));
#endif
                // 透明队列可读场景深度（pot_SceneDepth）：让 URP 生成 _CameraDepthTexture（不透明拷贝完成后才可用）
                if (queue == 1 && !planar) ConfigureInput(ScriptableRenderPassInput.Depth);
            }

            static void Draw(int queue, FrameIn f, CommandBuffer cmd)
            {
                var t0 = System.Diagnostics.Stopwatch.GetTimestamp();
                var len = Pack(queue, f);
                statPackTicks += System.Diagnostics.Stopwatch.GetTimestamp() - t0;
                packingPlanar = false;
                if (len <= 0) return;
                var slot = PotGfx_Submit(frame.GetBuffer(), len);
                cmd.IssuePluginEventAndData(PotGfx_RenderEvent(), 0, (IntPtr)slot);
            }

#if UNITY_6000_0_OR_NEWER
            class PassData
            {
                public int queue;
                public FrameIn input;
                public TextureHandle color, depth, shadow, sceneDepth;
            }

            public override void RecordRenderGraph(RenderGraph renderGraph, ContextContainer frameData)
            {
                var res = frameData.Get<UniversalResourceData>();
                using var builder = renderGraph.AddUnsafePass<PassData>(queue == 0 ? "PotGfx.Opaque" : "PotGfx.Transparent", out var d);
                FillFrameIn(frameIn, frameData);
                d.queue = queue;
                d.input = frameIn;
                d.color = res.activeColorTexture;
                d.depth = res.activeDepthTexture;
                d.shadow = res.mainShadowsTexture;
                d.sceneDepth = queue == 1 && !planar ? res.cameraDepthTexture : TextureHandle.nullHandle;
                builder.UseTexture(d.color, AccessFlags.ReadWrite);
                if (d.depth.IsValid()) builder.UseTexture(d.depth, AccessFlags.ReadWrite);
                if (d.shadow.IsValid()) builder.UseTexture(d.shadow);
                if (d.sceneDepth.IsValid()) builder.UseTexture(d.sceneDepth);
                builder.AllowPassCulling(false);
                builder.AllowGlobalStateModification(true);
                builder.SetRenderFunc((PassData p, UnsafeGraphContext ctx) =>
                {
                    var f = p.input;
                    f.shadowMap = p.shadow.IsValid() ? (Texture)p.shadow : null;
                    f.depth = p.sceneDepth.IsValid() ? (Texture)p.sceneDepth : null;
                    var cmd = CommandBufferHelpers.GetNativeCommandBuffer(ctx.cmd);
                    if (p.depth.IsValid()) cmd.SetRenderTarget((RenderTargetIdentifier)p.color, (RenderTargetIdentifier)p.depth);
                    else cmd.SetRenderTarget((RenderTargetIdentifier)p.color);
                    Draw(p.queue, f, cmd);
                });
            }
#else
            public override void OnCameraSetup(CommandBuffer cmd, ref RenderingData renderingData)
            {
                var r = renderingData.cameraData.renderer;
                ConfigureTarget(r.cameraColorTargetHandle, r.cameraDepthTargetHandle);
            }

            public override void Execute(ScriptableRenderContext context, ref RenderingData renderingData)
            {
                FillFrameIn(frameIn, ref renderingData);
                // 全局 _CameraDepthTexture 此时是别的相机（主相机上一帧）的
                if (planar) frameIn.depth = null;
                var cmd = CommandBufferPool.Get("PotGfx");
                Draw(queue, frameIn, cmd);
                context.ExecuteCommandBuffer(cmd);
                CommandBufferPool.Release(cmd);
            }
#endif
        }

        static GfxPass opaquePass, transparentPass, planarOpaquePass, planarTransparentPass;
        static PostPass postPass;
        static bool urpPostSuppressed;

        internal static void BeginCamera(ScriptableRenderContext ctx, Camera cam)
        {
            if (available != true || string.IsNullOrEmpty(backendName)) return;
            // 平面反射相机：gfx 物体也画进倒影（按其 cullingMask 过滤，scene.reflection 的 exclude 同样生效），不挂后处理链
            if (cam != null && cam == PotRender.PlanarCamera)
            {
                if (bindings.Count == 0) return;
                var pd = cam.GetUniversalAdditionalCameraData();
                if (pd == null || pd.scriptableRenderer == null) return;
                if (planarOpaquePass == null)
                {
                    planarOpaquePass = new GfxPass(0, RenderPassEvent.AfterRenderingOpaques, true);
                    planarTransparentPass = new GfxPass(1, RenderPassEvent.AfterRenderingTransparents, true);
                }
                pd.scriptableRenderer.EnqueuePass(planarOpaquePass);
                pd.scriptableRenderer.EnqueuePass(planarTransparentPass);
                return;
            }
            if (cam != PotScene.Camera) return;
            var data = cam.GetUniversalAdditionalCameraData();
            if (data == null || data.scriptableRenderer == null) return;
            if (post != null)
            {
                postPass ??= new PostPass();
                if (post.cfg.stage == 1)
                {
                    // 挂在 URP 后处理之后：与 scene.post（景深、bloom、色调映射等）共存，URP 会因此把后处理结果留在中间缓冲
                    if (urpPostSuppressed) { data.renderPostProcessing = true; urpPostSuppressed = false; }
                    postPass.renderPassEvent = RenderPassEvent.AfterRenderingPostProcessing;
                }
                else
                {
                    // 游戏自己的后处理链接管色调映射等：关掉 URP 后处理（SSAO 等渲染特性不受影响）
                    if (data.renderPostProcessing) { data.renderPostProcessing = false; urpPostSuppressed = true; }
                    postPass.renderPassEvent = RenderPassEvent.BeforeRenderingPostProcessing;
                }
                data.scriptableRenderer.EnqueuePass(postPass);
            }
            else if (urpPostSuppressed)
            {
                data.renderPostProcessing = true;
                urpPostSuppressed = false;
            }
            if (bindings.Count == 0) return;
            if (opaquePass == null)
            {
                opaquePass = new GfxPass(0, RenderPassEvent.AfterRenderingOpaques);
                transparentPass = new GfxPass(1, RenderPassEvent.AfterRenderingTransparents);
            }
            data.scriptableRenderer.EnqueuePass(opaquePass);
            data.scriptableRenderer.EnqueuePass(transparentPass);
        }

        // ---------------- 原生指针缓存 ----------------
        // 多线程渲染下 GetNativeTexturePtr、GetNativeVertexBufferPtr 等每次调用都要与渲染线程同步（空闲时约 10µs，渲染线程忙时更久）。
        // 逐 draw 取一遍时，每个相机的打包要花好几毫秒，所以一次渲染（beginContextRendering 到 endContextRendering）内按资源缓存：
        // 其间不运行游戏脚本，网格和贴图不会被改。RenderTexture 可能在两个相机之间被 URP 重新分配（如阴影图），只在一次打包内缓存。
        // 烘焙在渲染之外调用，不走缓存。

        static bool ptrCacheOn;
        static readonly Dictionary<Texture, IntPtr> texPtrs = new Dictionary<Texture, IntPtr>();
        static readonly Dictionary<Texture, IntPtr> rtPtrs = new Dictionary<Texture, IntPtr>();
        static readonly Dictionary<Mesh, KeyValuePair<IntPtr, IntPtr>> meshPtrs = new Dictionary<Mesh, KeyValuePair<IntPtr, IntPtr>>();
        static readonly Dictionary<GraphicsBuffer, IntPtr> bufPtrs = new Dictionary<GraphicsBuffer, IntPtr>();
        /// <summary>网格内置属性（attrs 顺序）的偏移与格式，前 5 个是偏移、后 5 个是格式；与指针缓存同寿命（一次渲染上下文）</summary>
        static readonly Dictionary<Mesh, int[]> meshLayouts = new Dictionary<Mesh, int[]>();
        static int statDraws, statFetches, statHits;
        static long statPackTicks;
        static float packUsAvg;
        static string lastStats = "";

        // 网格的顶点、索引缓冲指针和布局跨帧保留：网格只在 PotScene.Mesh / MeshAttribute / MeshSkin 与首次 UploadMeshData 时改，
        // 这些地方调 ForgetMesh。地图分块后每帧有约 400 个网格，逐帧重取一遍（每次都与渲染线程同步）打包要 10ms 左右，渲染线程忙时更久。
        static int meshSweep;

        /// <summary>网格内容或缓冲变了：丢掉缓存的原生指针与布局</summary>
        internal static void ForgetMesh(Mesh mesh)
        {
            if (mesh == null) return;
            meshPtrs.Remove(mesh);
            meshLayouts.Remove(mesh);
        }

        static readonly List<Mesh> deadMeshes = new List<Mesh>();

        static void ClearPtrCache()
        {
            texPtrs.Clear();
            rtPtrs.Clear();
            bufPtrs.Clear();
            // 已销毁的网格不会再被查到，隔一阵清一次，免得字典只增不减
            if (++meshSweep < 600) return;
            meshSweep = 0;
            deadMeshes.Clear();
            foreach (var m in meshPtrs.Keys) if (m == null) deadMeshes.Add(m);
            foreach (var m in meshLayouts.Keys) if (m == null) deadMeshes.Add(m);
            foreach (var m in deadMeshes) { meshPtrs.Remove(m); meshLayouts.Remove(m); }
        }

        internal static void BeginContext(ScriptableRenderContext ctx, List<Camera> cams)
        {
            ClearPtrCache();
            ptrCacheOn = true;
            statDraws = statFetches = statHits = 0;
            statPackTicks = 0;
        }

        internal static void EndContext(ScriptableRenderContext ctx, List<Camera> cams)
        {
            ptrCacheOn = false;
            ClearPtrCache();
            if (statDraws > 0)
            {
                // 打包耗时（微秒，指数平均），观察主线程打包开销用
                var us = statPackTicks * 1e6f / System.Diagnostics.Stopwatch.Frequency;
                packUsAvg = packUsAvg <= 0 ? us : packUsAvg * 0.9f + us * 0.1f;
                lastStats = statDraws + "," + statFetches + "," + statHits + "," + Mathf.RoundToInt(packUsAvg);
            }
        }

        /// <summary>最近一次渲染的 gfx 统计："draw 数,实际取原生指针次数,缓存命中次数,每帧打包微秒（指数平均）"（调试用）</summary>
        [Preserve]
        public static string FrameStats()
        {
            return lastStats;
        }

        static IntPtr TexPtr(Texture t)
        {
            if (!ptrCacheOn) return t.GetNativeTexturePtr();
            var map = t is RenderTexture ? rtPtrs : texPtrs;
            IntPtr p;
            if (map.TryGetValue(t, out p)) { statHits++; return p; }
            p = t.GetNativeTexturePtr();
            statFetches++;
            // 还没创建的贴图（指针为 0）不缓存，之后创建了能取到
            if (p != IntPtr.Zero) map[t] = p;
            return p;
        }

        static void MeshPtrs(Mesh mesh, out IntPtr vb, out IntPtr ib)
        {
            KeyValuePair<IntPtr, IntPtr> e;
            if (ptrCacheOn && meshPtrs.TryGetValue(mesh, out e)) { statHits += 2; vb = e.Key; ib = e.Value; return; }
            vb = mesh.GetNativeVertexBufferPtr(0);
            ib = mesh.GetNativeIndexBufferPtr();
            if (!ptrCacheOn) return;
            statFetches += 2;
            if (vb != IntPtr.Zero && ib != IntPtr.Zero) meshPtrs[mesh] = new KeyValuePair<IntPtr, IntPtr>(vb, ib);
        }

        /// <summary>网格内置属性的偏移与格式（每个属性要 4、5 次原生调用，同一网格在一帧里常被画多次，按渲染上下文缓存）</summary>
        static int[] MeshLayout(Mesh mesh)
        {
            int[] l;
            if (ptrCacheOn && meshLayouts.TryGetValue(mesh, out l)) return l;
            var n = attrs.Length;
            l = new int[n * 2];
            for (var i = 0; i < n; i++)
            {
                var a = attrs[i];
                if (!mesh.HasVertexAttribute(a) || mesh.GetVertexAttributeStream(a) != 0) continue;
                l[i] = mesh.GetVertexAttributeOffset(a);
                l[n + i] = AttrFormat(mesh.GetVertexAttributeFormat(a), mesh.GetVertexAttributeDimension(a));
            }
            if (ptrCacheOn) meshLayouts[mesh] = l;
            return l;
        }

        static IntPtr BufPtr(GraphicsBuffer b)
        {
            if (!ptrCacheOn) return b.GetNativeBufferPtr();
            IntPtr p;
            if (bufPtrs.TryGetValue(b, out p)) { statHits++; return p; }
            p = b.GetNativeBufferPtr();
            statFetches++;
            if (p != IntPtr.Zero) bufPtrs[b] = p;
            return p;
        }

        // ---------------- 每帧打包 ----------------

        /// <summary>内置统一变量（预置代码里声明，见 js/runtime/src/gfx.ts）</summary>
        static readonly Dictionary<string, float[]> builtins = new Dictionary<string, float[]>();
        static readonly MemoryStream frame = new MemoryStream(4096);
        static readonly BinaryWriter writer = new BinaryWriter(frame);
        static readonly List<Binding> drawList = new List<Binding>();
        /// <summary>当前打包可读的场景深度（pot_SceneDepth），仅透明队列打包期间非空</summary>
        static Texture sceneDepth;
        /// <summary>当前打包的是平面反射相机（倒影里不绑定正在写的 pot_PlanarMap）</summary>
        static bool packingPlanar;
        static readonly List<float> drawDist = new List<float>();
        static readonly Plane[] planes = new Plane[6];
        static byte[] block = new byte[256];
        static readonly Vector3[] shDirs = { Vector3.up, Vector3.forward, Vector3.down };
        static readonly Color[] shOut = new Color[3];
        static readonly int sunDirId = Shader.PropertyToID("_PotSunDir");
        static readonly int sunColorId = Shader.PropertyToID("_PotSunColor");
        static readonly int fogColorId = Shader.PropertyToID("_PotFogColor");
        static readonly int fogDensityId = Shader.PropertyToID("_PotFogDensity");
        static readonly int fogHeightId = Shader.PropertyToID("_PotFogHeight");
        static readonly int fogBaseId = Shader.PropertyToID("_PotFogBase");
        static readonly int fogSunId = Shader.PropertyToID("_PotFogSun");

        static float[] Builtin(string name, int n)
        {
            float[] v;
            if (!builtins.TryGetValue(name, out v)) builtins[name] = v = new float[n];
            return v;
        }

        static void SetMat(string name, Matrix4x4 m)
        {
            var v = Builtin(name, 16);
            for (var i = 0; i < 16; i++) v[i] = m[i];
        }

        static void SetVec(string name, float x, float y, float z, float w)
        {
            var v = Builtin(name, 4);
            v[0] = x; v[1] = y; v[2] = z; v[3] = w;
        }

        static void SetVec(string name, Vector4 c)
        {
            SetVec(name, c.x, c.y, c.z, c.w);
        }

        static void FrameBuiltins(Camera cam, Matrix4x4 gpuProj, FrameIn f)
        {
            var view = cam.worldToCameraMatrix;
            SetMat("pot_View", view);
            SetMat("pot_Proj", gpuProj);
            SetMat("pot_ViewProj", gpuProj * view);
            var cp = cam.transform.position;
            SetVec("pot_CameraPos", cp.x, cp.y, cp.z, 1);
            SetVec("pot_Time", Time.time, Time.deltaTime, Time.frameCount, Time.unscaledTime);
            float w = cam.pixelWidth, h = cam.pixelHeight;
            SetVec("pot_ScreenSize", w, h, 1f / Mathf.Max(1, w), 1f / Mathf.Max(1, h));
            SetVec("pot_SunDir", Shader.GetGlobalVector(sunDirId));
            SetVec("pot_SunColor", Shader.GetGlobalVector(sunColorId));
            RenderSettings.ambientProbe.Evaluate(shDirs, shOut);
            SetVec("pot_AmbientSky", shOut[0].r, shOut[0].g, shOut[0].b, 1);
            SetVec("pot_AmbientEquator", shOut[1].r, shOut[1].g, shOut[1].b, 1);
            SetVec("pot_AmbientGround", shOut[2].r, shOut[2].g, shOut[2].b, 1);
            // 雾与 PotCommon.hlsl 同源（_PotFog*，由 scene.fog 设置），不读 RenderSettings
            var fc = Shader.GetGlobalVector(fogColorId);
            SetVec("pot_Fog", fc.x, fc.y, fc.z, Shader.GetGlobalFloat(fogDensityId));
            SetVec("pot_FogParams", Shader.GetGlobalFloat(fogHeightId), Shader.GetGlobalFloat(fogBaseId), Shader.GetGlobalFloat(fogSunId), 0);
            SetVec("pot_Env", RenderSettings.reflectionIntensity, PotRender.EnvTexture != null ? 1 : 0, 0, 0);
            var pc = PotRender.PlanarCamera;
            var planarOn = pc != null && pc != cam && PotRender.PlanarTexture != null;
            SetVec("pot_Planar", planarOn ? 1 : 0, PotRender.PlanarHeight, 0, 0);
            // 非 GPU 投影：uv = ndc.xy*0.5+0.5（Unity 在 D3D 上翻转 RT 的渲染方向，与 gfx.bake 同约定）
            SetMat("pot_PlanarVP", planarOn ? pc.projectionMatrix * pc.worldToCameraMatrix : Matrix4x4.identity);
            // 后处理用：非 GPU 投影（uv = ndc.xy*0.5+0.5，ndc.z 在 [-1,1]），配合 <pot/post> 从深度重建世界坐标
            var screenVP = cam.projectionMatrix * view;
            SetMat("pot_ScreenVP", screenVP);
            SetMat("pot_ScreenInvVP", screenVP.inverse);
            SetVec("pot_DepthParams", cam.nearClipPlane, cam.farClipPlane, SystemInfo.usesReversedZBuffer ? 1 : 0, 0);
            // 相机：x 竖直视野（弧度），y 宽高比，z = tan(fov/2)（正交相机为 0），w 正交半高（透视为 0）
            var fovRad = cam.fieldOfView * Mathf.Deg2Rad;
            SetVec("pot_Camera", fovRad, cam.aspect, cam.orthographic ? 0 : Mathf.Tan(fovRad * 0.5f), cam.orthographic ? cam.orthographicSize : 0);
            // 相机实际渲染分辨率（含 URP renderScale），后处理 pass 里 pot_ScreenSize 是输出目标尺寸，它保持相机尺寸
            float rw = Mathf.Max(1, f != null && f.desc.width > 0 ? f.desc.width : cam.pixelWidth), rh = Mathf.Max(1, f != null && f.desc.height > 0 ? f.desc.height : cam.pixelHeight);
            SetVec("pot_Resolution", rw, rh, 1f / rw, 1f / rh);
        }

        static void ObjectBuiltins(Transform t)
        {
            var m = t.localToWorldMatrix;
            var inv = m.inverse;
            SetMat("pot_Model", m);
            SetMat("pot_ModelInv", inv);
            // 法线矩阵 = (M^-1)^T 的左上 3x3，列主序
            var n = Builtin("pot_NormalMatrix", 9);
            for (var c = 0; c < 3; c++)
                for (var r = 0; r < 3; r++) n[c * 3 + r] = inv[c, r];
        }

        static readonly int shadowMapId = Shader.PropertyToID("_MainLightShadowmapTexture");
        static readonly float[] shadowMats = new float[64];
        static readonly float[] shadowSpheres = new float[16];
        static int shadowFrame = -1;
        static Camera shadowCam;
        static Texture shadowTex;

        /// <summary>
        /// 主光阴影：按 URP MainLightShadowCasterPass.Setup 的同一算法复算级联矩阵（全局变量要到 Submit 才生效，
        /// 读 _MainLightShadowmapWorldToShadow 只能拿到上一帧）。贴图取 URP 的 shadowmap（RTHandle 跨帧稳定）。
        /// </summary>
        static Texture ShadowBuiltins(FrameIn f)
        {
            var cam = f.camera;
            if (shadowFrame == Time.frameCount && shadowCam == cam) return shadowTex;
            shadowFrame = Time.frameCount;
            shadowCam = cam;
            shadowTex = null;
            SetVec("pot_ShadowParams", 0, 0, 0, 0);
            var sd = f.shadow;
            var li = f.mainLightIndex;
            if (!sd.supportsMainLightShadows || li < 0 || li >= f.visibleLights.Length) return null;
            var vl = f.visibleLights[li];
            var light = vl.light;
            if (light == null || light.shadows == LightShadows.None || vl.lightType != LightType.Directional) return null;
            if (!f.cull.GetShadowCasterBounds(li, out _)) return null;
            var tex = f.shadowMap;
            if (tex == null) return null;
            var n = Mathf.Clamp(sd.mainLightShadowCascadesCount, 1, 4);
            var res = ShadowUtils.GetMaxTileResolutionInAtlas(sd.mainLightShadowmapWidth, sd.mainLightShadowmapHeight, n);
            var w = sd.mainLightShadowmapWidth;
            var h = n == 2 ? sd.mainLightShadowmapHeight >> 1 : sd.mainLightShadowmapHeight;
            Array.Clear(shadowSpheres, 0, 16);
            for (var c = 0; c < n; c++)
            {
#if UNITY_6000_0_OR_NEWER
                if (!ShadowUtils.ExtractDirectionalLightMatrix(ref f.cull, sd, li, c, w, h, res, light.shadowNearPlane,
                        out var sphere, out var slice)) return null;
#else
                if (!ShadowUtils.ExtractDirectionalLightMatrix(ref f.cull, ref sd, li, c, w, h, res, light.shadowNearPlane,
                        out var sphere, out var slice)) return null;
#endif
                var m = slice.shadowTransform;
                for (var i = 0; i < 16; i++) shadowMats[c * 16 + i] = m[i];
                shadowSpheres[c * 4] = sphere.x; shadowSpheres[c * 4 + 1] = sphere.y;
                shadowSpheres[c * 4 + 2] = sphere.z; shadowSpheres[c * 4 + 3] = sphere.w;
            }
            builtins["pot_ShadowMatrix"] = shadowMats;
            builtins["pot_ShadowSpheres"] = shadowSpheres;
            SetVec("pot_ShadowParams", light.shadowStrength, n, f.maxShadowDistance, SystemInfo.usesReversedZBuffer ? 1 : 0);
            shadowTex = tex;
            return tex;
        }

        // ---------------- 附加光源（点光 / 聚光） ----------------

        const int MaxLights = 16;
        struct GfxLight { public Vector3 pos; public float range; public Vector4 color, spot, atten; public float lum; }
        static readonly List<GfxLight> frameLights = new List<GfxLight>();
        static int lightFrame = -1;
        static Camera lightCam;
        static readonly float[] lightPos = new float[MaxLights * 4];
        static readonly float[] lightColor = new float[MaxLights * 4];
        static readonly float[] lightSpot = new float[MaxLights * 4];
        static readonly float[] lightAtten = new float[MaxLights * 4];
        static readonly int[] pick = new int[MaxLights];
        static readonly float[] pickScore = new float[MaxLights];

        /// <summary>本帧可见的附加光源（URP 剔除结果，除主光外的点光、聚光），参数与 URP 的 InitializeLightConstants 一致</summary>
        static void LightBuiltins(FrameIn f)
        {
            var cam = f.camera;
            if (lightFrame == Time.frameCount && lightCam == cam) return;
            lightFrame = Time.frameCount;
            lightCam = cam;
            frameLights.Clear();
            builtins["pot_LightPos"] = lightPos;
            builtins["pot_LightColor"] = lightColor;
            builtins["pot_LightSpot"] = lightSpot;
            builtins["pot_LightAtten"] = lightAtten;
            var vls = f.visibleLights;
            for (var i = 0; i < vls.Length; i++)
            {
                if (i == f.mainLightIndex) continue;
                var vl = vls[i];
                if (vl.lightType != LightType.Point && vl.lightType != LightType.Spot) continue;
                var c = vl.finalColor;
                var lum = c.r * 0.2126f + c.g * 0.7152f + c.b * 0.0722f;
                if (lum <= 0) continue;
                var m = vl.localToWorldMatrix;
                var gl = new GfxLight { pos = m.GetColumn(3), range = Mathf.Max(vl.range, 1e-3f), color = new Vector4(c.r, c.g, c.b, 0), lum = lum };
                if (vl.lightType == LightType.Spot)
                {
                    var fw = (Vector3)m.GetColumn(2);
                    var cosOuter = Mathf.Cos(Mathf.Deg2Rad * vl.spotAngle * 0.5f);
                    var inner = vl.light != null ? vl.light.innerSpotAngle : vl.spotAngle * 0.8f;
                    var cosInner = Mathf.Cos(Mathf.Deg2Rad * inner * 0.5f);
                    var inv = 1f / Mathf.Max(0.001f, cosInner - cosOuter);
                    gl.spot = new Vector4(-fw.x, -fw.y, -fw.z, 0);
                    gl.atten = new Vector4(inv, -cosOuter * inv, 0, 0);
                }
                else
                {
                    gl.spot = new Vector4(0, 0, 1, 0);
                    gl.atten = new Vector4(0, 1, 0, 0);
                }
                frameLights.Add(gl);
            }
        }

        /// <summary>按物体包围盒挑最多 16 个影响它的附加光（包围盒与光照范围相交，按 亮度/距离² 取前 16）</summary>
        static void ObjectLights(Renderer r, Vector3 fallback)
        {
            var n = 0;
            var bounds = r != null ? r.bounds : new Bounds(fallback, Vector3.zero);
            for (var i = 0; i < frameLights.Count; i++)
            {
                var l = frameLights[i];
                var d2 = bounds.SqrDistance(l.pos);
                if (d2 >= l.range * l.range) continue;
                var score = l.lum / (d2 + 1f);
                if (n < MaxLights) { pick[n] = i; pickScore[n] = score; n++; continue; }
                var worst = 0;
                for (var k = 1; k < MaxLights; k++) if (pickScore[k] < pickScore[worst]) worst = k;
                if (score > pickScore[worst]) { pick[worst] = i; pickScore[worst] = score; }
            }
            for (var k = 0; k < n; k++)
            {
                var l = frameLights[pick[k]];
                var o = k * 4;
                lightPos[o] = l.pos.x; lightPos[o + 1] = l.pos.y; lightPos[o + 2] = l.pos.z; lightPos[o + 3] = 1f / (l.range * l.range);
                lightColor[o] = l.color.x; lightColor[o + 1] = l.color.y; lightColor[o + 2] = l.color.z; lightColor[o + 3] = 0;
                lightSpot[o] = l.spot.x; lightSpot[o + 1] = l.spot.y; lightSpot[o + 2] = l.spot.z; lightSpot[o + 3] = 0;
                lightAtten[o] = l.atten.x; lightAtten[o + 1] = l.atten.y; lightAtten[o + 2] = 0; lightAtten[o + 3] = 0;
            }
            SetVec("pot_LightCount", n, 0, 0, 0);
        }

        static int AttrFormat(VertexAttributeFormat f, int dim)
        {
            if (f == VertexAttributeFormat.Float32) return dim == 1 ? 7 : dim == 2 ? 1 : dim == 3 ? 2 : dim == 4 ? 3 : 0;
            if (f == VertexAttributeFormat.UNorm8 && dim == 4) return 4;
            if (f == VertexAttributeFormat.Float16) return dim == 2 ? 5 : dim == 4 ? 6 : 0;
            return 0;
        }

        static readonly VertexAttribute[] attrs = { VertexAttribute.Position, VertexAttribute.Normal, VertexAttribute.TexCoord0, VertexAttribute.Color, VertexAttribute.Tangent };

        /// <summary>location i 的自定义属性在网格里对应的 UV 通道属性（找不到返回 false）</summary>
        static bool MeshInput(GpuProgram p, Mesh mesh, int i, out VertexAttribute a)
        {
            a = VertexAttribute.TexCoord1;
            var name = p.inputs[i];
            if (name == null || p.instanced[i]) return false;
            var ch = PotScene.MeshAttributeChannel(mesh, name);
            if (ch < 1 || ch > 7) return false;
            a = VertexAttribute.TexCoord0 + ch;
            return mesh.HasVertexAttribute(a) && mesh.GetVertexAttributeStream(a) == 0;
        }

        static int InputOffset(GpuProgram p, Binding b, Mesh mesh, int i)
        {
            if (p.instanced[i]) return InstanceOffset(b, p.inputs[i]);
            VertexAttribute a;
            return MeshInput(p, mesh, i, out a) ? mesh.GetVertexAttributeOffset(a) : 0;
        }

        static int InputFormat(GpuProgram p, Binding b, Mesh mesh, int i)
        {
            if (p.instanced[i]) return InstanceFormat(b, p.inputs[i]);
            VertexAttribute a;
            return MeshInput(p, mesh, i, out a) ? AttrFormat(mesh.GetVertexAttributeFormat(a), mesh.GetVertexAttributeDimension(a)) : 0;
        }

        static int InstanceIndex(Binding b, string name)
        {
            if (b.instCount <= 0 || b.instNames == null || name == null) return -1;
            for (var i = 0; i < b.instNames.Length; i++) if (b.instNames[i] == name) return i;
            return -1;
        }

        static int InstanceOffset(Binding b, string name)
        {
            var i = InstanceIndex(b, name);
            return i < 0 ? 0 : b.instOffsets[i];
        }

        /// <summary>实例属性格式：Float1-4 加 AF_Instance；布局里没有该名字时为 0（读缺省值 0）</summary>
        static int InstanceFormat(Binding b, string name)
        {
            var i = InstanceIndex(b, name);
            if (i < 0) return 0;
            var s = b.instSizes[i];
            return (s == 1 ? 7 : s == 2 ? 1 : s == 3 ? 2 : 3) | AF_Instance;
        }

        static void WriteInstances(Binding b)
        {
            var ptr = b.instBuf != null && b.instCount > 0 ? BufPtr(b.instBuf) : IntPtr.Zero;
            writer.Write(ptr.ToInt64());
            writer.Write(ptr == IntPtr.Zero ? 0 : b.instStride);
            writer.Write(ptr == IntPtr.Zero ? 0 : b.instCount);
        }

        static int SamplerBits(Texture t)
        {
            // 深度贴图在 GLES3/WebGL2 上不能线性过滤（会被视为不完整、读出 0），一律钳位 + 点采样
            var rt = t as RenderTexture;
            if (rt != null && (rt.graphicsFormat == GraphicsFormat.None || GraphicsFormatUtility.IsDepthFormat(rt.graphicsFormat))) return 1;
            var bits = 0;
            if (t.wrapMode == TextureWrapMode.Clamp) bits |= 1;
            bits |= (t.filterMode == FilterMode.Point ? 0 : t.filterMode == FilterMode.Bilinear ? 1 : 2) << 1;
            if (t.anisoLevel > 1) bits |= 8;
            if (GraphicsFormatUtility.IsSRGBFormat(t.graphicsFormat)) bits |= 16;
            return bits;
        }

        /// <summary>按反射把统一变量写进 std140 块</summary>
        static int WriteBlock(ReflStage s, Binding b, Binding shared = null)
        {
            var size = (s.size + 15) & ~15;
            if (size <= 0 || s.members == null) return 0;
            if (block.Length < size) block = new byte[Mathf.NextPowerOfTwo(size)];
            Array.Clear(block, 0, size);
            foreach (var m in s.members)
            {
                float[] src;
                if (!b.uniforms.TryGetValue(m.name, out src) && (shared == null || !shared.uniforms.TryGetValue(m.name, out src)) && !builtins.TryGetValue(m.name, out src)) continue;
                var cols = Mathf.Max(1, m.cols);
                var vec = Mathf.Max(1, m.vec);
                var count = Mathf.Max(1, m.array);
                var elem = cols * vec;
                var isInt = m.@base != "f";
                if (!isInt)
                {
                    // 浮点：一列内的分量在 std140 里是连续的，按列整段拷贝；紧密排列（vec4 数组、mat4 等）时整个成员一次拷完
                    var room = (size - m.offset) >> 2;
                    if (room <= 0) continue;
                    var colStride = cols > 1 ? m.matrixStride : vec * 4;
                    if (colStride == vec * 4 && (count == 1 || m.arrayStride == elem * 4))
                    {
                        var n = Mathf.Min(Mathf.Min(count * elem, src.Length), room);
                        if (n > 0) Buffer.BlockCopy(src, 0, block, m.offset, n * 4);
                        continue;
                    }
                    for (var e = 0; e < count; e++)
                    {
                        var eoff = m.offset + e * m.arrayStride;
                        for (var c = 0; c < cols; c++)
                        {
                            var si = e * elem + c * vec;
                            if (si >= src.Length) goto next;
                            var coff = eoff + c * m.matrixStride;
                            var n = Mathf.Min(Mathf.Min(vec, src.Length - si), (size - coff) >> 2);
                            if (n > 0) Buffer.BlockCopy(src, si * 4, block, coff, n * 4);
                        }
                    }
                    continue;
                }
                for (var e = 0; e < count; e++)
                {
                    var eoff = m.offset + e * m.arrayStride;
                    for (var c = 0; c < cols; c++)
                    {
                        var coff = eoff + c * m.matrixStride;
                        for (var k = 0; k < vec; k++)
                        {
                            var si = e * elem + c * vec + k;
                            if (si >= src.Length) goto next;
                            var at = coff + k * 4;
                            if (at + 4 > size) continue;
                            var iv = (int)src[si];
                            block[at] = (byte)iv; block[at + 1] = (byte)(iv >> 8); block[at + 2] = (byte)(iv >> 16); block[at + 3] = (byte)(iv >> 24);
                        }
                    }
                }
                next:;
            }
            writer.Write(size);
            writer.Write(block, 0, size);
            return size;
        }

        static int Pack(int queue, FrameIn f)
        {
            var cam = f.camera;
            drawList.Clear();
            drawDist.Clear();
            rtPtrs.Clear();
            GeometryUtility.CalculateFrustumPlanes(cam, planes);
            var camPos = cam.transform.position;
            var mask = cam.cullingMask;
            packingPlanar = cam == PotRender.PlanarCamera;
            List<int> dead = null;
            foreach (var kv in bindings)
            {
                var b = kv.Value;
                if (b.queue != queue) continue;
                var go = PotScene.GetObject(b.obj);
                if (go == null) { b.ReleaseInstances(); (dead ??= new List<int>()).Add(kv.Key); continue; }
                if (!go.activeInHierarchy || !programs.ContainsKey(b.program)) continue;
                // 相机不渲染的层（例如倒影排除的层）不画
                if ((mask & (1 << go.layer)) == 0) continue;
                var r = go.GetComponent<Renderer>();
                // visible(false)：Unity 渲染器被禁用，运行时着色器这条路径也要跟着不画
                if (r != null && !r.enabled) continue;
                // 实例化时网格包围盒不含各实例的位置，不做视锥剔除
                if (r != null && !b.noFrustumCull && b.instCount == 0 && !GeometryUtility.TestPlanesAABB(planes, r.bounds)) continue;
                drawList.Add(b);
                drawDist.Add(queue == 1 ? (go.transform.position - camPos).sqrMagnitude : 0);
            }
            if (dead != null) foreach (var id in dead) bindings.Remove(id);
            if (drawList.Count == 0) return 0;
            if (queue == 1)
            {
                // 透明：由远到近
                var idx = new int[drawList.Count];
                for (var i = 0; i < idx.Length; i++) idx[i] = i;
                Array.Sort(idx, (a, c) => drawDist[c].CompareTo(drawDist[a]));
                var sorted = new Binding[idx.Length];
                for (var i = 0; i < idx.Length; i++) sorted[i] = drawList[idx[i]];
                drawList.Clear();
                drawList.AddRange(sorted);
            }

            var flipped = f.flipped;
            FrameBuiltins(cam, GL.GetGPUProjectionMatrix(cam.projectionMatrix, flipped), f);
            var shadowMap = ShadowBuiltins(f);
            LightBuiltins(f);
            var frameFlags = (flipped ? F_FrontCCW : 0) | (SystemInfo.usesReversedZBuffer ? F_ReversedZ : 0);
            var env = PotRender.EnvTexture;
            // 不透明队列在深度拷贝之前执行，只给透明队列绑真实深度，避免读到上一帧或未初始化的内容
            sceneDepth = queue == 1 ? f.depth : null;

            frame.SetLength(0);
            writer.Write(0);
            var count = 0;
            foreach (var b in drawList)
            {
                var go = PotScene.GetObject(b.obj);
                var mf = go.GetComponent<MeshFilter>();
                var mesh = mf != null ? mf.sharedMesh : null;
                if (mesh == null || mesh.vertexCount == 0) continue;
                ObjectBuiltins(go.transform);
                ObjectLights(go.GetComponent<Renderer>(), go.transform.position);
                if (WriteDraw(b, programs[b.program], mesh, b.flags | frameFlags, env, shadowMap)) count++;
            }
            sceneDepth = null;
            return Finish(count);
        }

        static int Finish(int count, int start = 0)
        {
            if (count == 0) return 0;
            var len = (int)frame.Position;
            frame.Position = start;
            writer.Write(count);
            frame.Position = len;
            return len;
        }

        /// <summary>写出一个 draw（网格须已 UploadMeshData，位置在流 0）；内置量须已设置好</summary>
        static bool WriteDraw(Binding b, GpuProgram p, Mesh mesh, int flags, Texture env, Texture shadowMap = null, Binding shared = null, Dictionary<string, Texture> inputs = null)
        {
            if (mesh.GetVertexAttributeStream(VertexAttribute.Position) != 0) return false;
            IntPtr vb, ib;
            MeshPtrs(mesh, out vb, out ib);
            if (vb == IntPtr.Zero || ib == IntPtr.Zero) return false;
            statDraws++;
            var sub = mesh.GetSubMesh(0);

            writer.Write(p.id);
            writer.Write(flags);
            writer.Write(vb.ToInt64());
            writer.Write(ib.ToInt64());
            writer.Write(mesh.GetVertexBufferStride(0));
            writer.Write(mesh.indexFormat == IndexFormat.UInt32 ? 1 : 0);
            writer.Write(sub.indexStart);
            writer.Write(sub.indexCount);
            writer.Write(sub.baseVertex);
            var layout = MeshLayout(mesh);
            for (var i = 0; i < attrs.Length; i++) writer.Write(layout[i]);
            for (var i = BuiltinAttrs; i < AttrCount; i++) writer.Write(InputOffset(p, b, mesh, i));
            for (var i = 0; i < attrs.Length; i++) writer.Write(layout[attrs.Length + i]);
            for (var i = BuiltinAttrs; i < AttrCount; i++) writer.Write(InputFormat(p, b, mesh, i));
            WriteInstances(b);

            // 贴图
            var texPos = frame.Position;
            writer.Write(0);
            var nt = 0;
            foreach (var t in p.textures)
            {
                Texture tex = null;
                int texId;
                if (t.Key == "pot_EnvMap") tex = env;
                else if (t.Key == "pot_ShadowMap") tex = shadowMap != null ? shadowMap : Texture2D.whiteTexture;
                else if (t.Key == "pot_PlanarMap") tex = PotRender.PlanarTexture != null && !packingPlanar ? PotRender.PlanarTexture : Texture2D.blackTexture;
                // 没有场景深度时视为无限远：reversed Z 远处为 0，否则为 1
                else if (t.Key == "pot_SceneDepth") tex = sceneDepth != null ? sceneDepth : SystemInfo.usesReversedZBuffer ? Texture2D.blackTexture : Texture2D.whiteTexture;
                else if (inputs != null && inputs.TryGetValue(t.Key, out tex)) { }
                else if (b.textures.TryGetValue(t.Key, out texId) || (shared != null && shared.textures.TryGetValue(t.Key, out texId))) tex = PotScene.GetTexture(texId);
                if (tex == null) continue;
                var ptr = TexPtr(tex);
                if (ptr == IntPtr.Zero) continue;
                writer.Write(t.Value);
                writer.Write(t.Key == "pot_EnvMap" || t.Key == "pot_PlanarMap" ? (1 | (2 << 1)) : t.Key == "pot_ShadowMap" || t.Key == "pot_SceneDepth" ? 1 : SamplerBits(tex));
                writer.Write(ptr.ToInt64());
                nt++;
            }
            var endPos = frame.Position;
            frame.Position = texPos;
            writer.Write(nt);
            frame.Position = endPos;

            if (WriteBlock(p.vs, b, shared) == 0) writer.Write(0);
            if (WriteBlock(p.fs, b, shared) == 0) writer.Write(0);
            return true;
        }

        // ---------------- 烘焙到贴图 ----------------

        /// <summary>烘焙用的临时绑定（负 id，与对象绑定分开存放）</summary>
        static readonly Dictionary<int, Binding> bakes = new Dictionary<int, Binding>();
        static int nextBake = -1;
        static Mesh bakeQuad;

        static Binding Find(int id)
        {
            Binding b;
            if (id < 0) bakes.TryGetValue(id, out b);
            else bindings.TryGetValue(id, out b);
            return b;
        }

        /// <summary>开始一次烘焙：返回临时绑定 id（负数），之后用 Uniform/UniformArray/Texture 设参数，再调用 Bake</summary>
        [Preserve]
        public static int BakeBegin()
        {
            var id = nextBake;
            nextBake = nextBake <= -0x3fffffff ? -1 : nextBake - 1;
            bakes[id] = new Binding { obj = id };
            return id;
        }

        static Mesh BakeQuad()
        {
            if (bakeQuad != null) return bakeQuad;
            // 位置即裁剪坐标（xy 在 [-1,1]），UV 0..1。D3D 等 UV 原点在上的平台，v=0 对应显存第 0 行即裁剪 y=+1
            var top = SystemInfo.graphicsUVStartsAtTop;
            Func<float, float> y = v => top ? 1 - 2 * v : 2 * v - 1;
            bakeQuad = new Mesh { name = "pot_bake_quad" };
            bakeQuad.vertices = new[] { new Vector3(-1, y(0), 0), new Vector3(1, y(0), 0), new Vector3(1, y(1), 0), new Vector3(-1, y(1), 0) };
            bakeQuad.uv = new[] { new Vector2(0, 0), new Vector2(1, 0), new Vector2(1, 1), new Vector2(0, 1) };
            bakeQuad.normals = new[] { Vector3.back, Vector3.back, Vector3.back, Vector3.back };
            bakeQuad.triangles = new[] { 0, 1, 2, 0, 2, 3 };
            bakeQuad.UploadMeshData(false);
            return bakeQuad;
        }

        static GraphicsFormat BakeFormat(string f)
        {
            switch (f)
            {
                case "srgb": return GraphicsFormat.R8G8B8A8_SRGB;
                case "rgba16f": return GraphicsFormat.R16G16B16A16_SFloat;
                case "rgba32f": return GraphicsFormat.R32G32B32A32_SFloat;
                case "r8": return GraphicsFormat.R8_UNorm;
                case "rg8": return GraphicsFormat.R8G8_UNorm;
                default: return GraphicsFormat.R8G8B8A8_UNorm;
            }
        }

        /// <summary>
        /// 用程序画一个全屏四边形到新建的贴图（可多目标 MRT，片元着色器按 layout(location=i) 输出）。
        /// targets："格式,mip,wrap,filter,aniso" 以分号分隔；格式 rgba8/srgb/rgba16f/rgba32f/r8/rg8，wrap 0 重复 1 夹取，filter 0 点 1 双线性 2 三线性。
        /// blend 为 flags 的混合位（0 无）。返回贴图 id 列表（逗号分隔），出错返回 "!原因"。临时绑定随之释放。
        /// </summary>
        [Preserve]
        public static string Bake(int bindId, string program, int width, int height, string targets, int blend)
        {
            Binding b;
            if (!bakes.TryGetValue(bindId, out b)) return "!无效的烘焙句柄";
            bakes.Remove(bindId);
            var why = Check();
            if (why != null) return "!" + why;
            GpuProgram p;
            if (!programs.TryGetValue(program ?? "", out p)) return "!程序不存在：" + program;
            if (width <= 0 || height <= 0 || width > 8192 || height > 8192) return "!尺寸无效：" + width + "x" + height;
            var specs = (targets ?? "").Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
            if (specs.Length == 0 || specs.Length > 8) return "!目标数应为 1 到 8";

            var rts = new RenderTexture[specs.Length];
            var ids = new RenderTargetIdentifier[specs.Length];
            var mips = new bool[specs.Length];
            for (var i = 0; i < specs.Length; i++)
            {
                var s = specs[i].Split(',');
                var fmt = BakeFormat(s[0].Trim());
                var mip = s.Length > 1 && s[1] == "1";
                var desc = new RenderTextureDescriptor(width, height, fmt, 0, mip ? -1 : 1)
                {
                    useMipMap = mip,
                    autoGenerateMips = false,
                    msaaSamples = 1,
                };
                var rt = new RenderTexture(desc) { name = "pot_bake" };
                rt.wrapMode = s.Length > 2 && s[2] == "1" ? TextureWrapMode.Clamp : TextureWrapMode.Repeat;
                var filter = s.Length > 3 ? s[3] : "2";
                rt.filterMode = filter == "0" ? FilterMode.Point : filter == "1" || !mip ? FilterMode.Bilinear : FilterMode.Trilinear;
                int aniso;
                rt.anisoLevel = s.Length > 4 && int.TryParse(s[4], out aniso) ? aniso : 1;
                rt.Create();
                rts[i] = rt;
                ids[i] = rt;
                mips[i] = mip;
            }

            // 内置量：单位模型矩阵；视图/投影保持上一帧的值（烘焙着色器一般用不到）
            SetMat("pot_Model", Matrix4x4.identity);
            SetMat("pot_ModelInv", Matrix4x4.identity);
            var n = Builtin("pot_NormalMatrix", 9);
            for (var i = 0; i < 9; i++) n[i] = i % 4 == 0 ? 1 : 0;
            SetVec("pot_ScreenSize", width, height, 1f / width, 1f / height);
            SetVec("pot_Time", Time.time, Time.deltaTime, Time.frameCount, Time.unscaledTime);

            frame.SetLength(0);
            writer.Write(0);
            // 不剔除、不写深度、关深度测试
            var flags = 2 | ((blend & 3) << F_BlendShift) | F_NoDepthTest;
            var sp = Builtin("pot_ShadowParams", 4);
            var savedStrength = sp[0];
            sp[0] = 0; // 烘焙不接收阴影
            var lc = Builtin("pot_LightCount", 4);
            var savedLights = lc[0];
            lc[0] = 0; // 也不受附加光、平面反射影响
            var pl = Builtin("pot_Planar", 4);
            var savedPlanar = pl[0];
            pl[0] = 0;
            var ok = WriteDraw(b, p, BakeQuad(), flags, PotRender.EnvTexture);
            sp[0] = savedStrength;
            lc[0] = savedLights;
            pl[0] = savedPlanar;
            var len = Finish(ok ? 1 : 0);
            if (len <= 0)
            {
                foreach (var rt in rts) UnityEngine.Object.Destroy(rt);
                return "!无法提交烘焙";
            }
            var slot = PotGfx_Submit(frame.GetBuffer(), len);
            var cmd = new CommandBuffer { name = "PotGfx.Bake" };
            if (ids.Length == 1) cmd.SetRenderTarget(ids[0]);
            else cmd.SetRenderTarget(ids, ids[0]);
            cmd.ClearRenderTarget(false, true, Color.clear);
            cmd.IssuePluginEventAndData(PotGfx_RenderEvent(), 0, (IntPtr)slot);
            for (var i = 0; i < rts.Length; i++) if (mips[i]) cmd.GenerateMips(rts[i]);
            Graphics.ExecuteCommandBuffer(cmd);
            cmd.Release();

            var sb = new StringBuilder();
            for (var i = 0; i < rts.Length; i++)
            {
                if (i > 0) sb.Append(',');
                sb.Append(PotScene.RegisterTexture(rts[i]));
            }
            return sb.ToString();
        }

        // ---------------- 每帧后处理链 ----------------

        [Serializable] class PostTargetCfg { public string name; public int width, height; public float scale = 1; public string format = "rgba16f"; public int filter = 1; public int history; }
        [Serializable] class PostPassCfg { public string program; public string output; public string[] inputs; public int bind; public int blend; }
        /// <summary>stage：0 = URP 后处理之前（并关闭 URP 后处理），1 = URP 后处理之后（共存）</summary>
        [Serializable] class PostChainCfg { public PostTargetCfg[] targets; public PostPassCfg[] passes; public int shared; public int stage; }

        class PostTarget
        {
            public PostTargetCfg cfg;
            public readonly RenderTexture[] rts = new RenderTexture[2];
            /// <summary>history 目标：rts[cur] 为最近写入的结果</summary>
            public int cur;
            public bool fresh;
        }

        class PostChain
        {
            public PostChainCfg cfg;
            public readonly Dictionary<string, PostTarget> targets = new Dictionary<string, PostTarget>();
            public string[][] inputUniforms, inputTargets;
            public bool[] disabled;
        }

        static PostChain post;
        static RenderTexture postScene;
        static readonly Dictionary<string, Texture> postInputs = new Dictionary<string, Texture>();
        static readonly Binding emptyBinding = new Binding();
        static readonly int depthTexId = Shader.PropertyToID("_CameraDepthTexture");

        /// <summary>
        /// 设置每帧后处理链（替换旧链）；json 为空串表示关闭。
        /// json：{ targets:[{name,width,height,scale,format,filter,history}], passes:[{program,output,inputs:["uniform=目标"],bind,blend}], shared }
        /// 输入目标名：scene（本帧相机画面的 HDR 拷贝）、depth（相机深度纹理，原始值）或 targets 中的名字；output 为目标名或 screen（写回相机画面）。
        /// bind/shared 为 BakeBegin 得到的临时绑定（逐 pass / 全链共享的 uniform），随链释放。返回空串成功，否则为错误。
        /// </summary>
        [Preserve]
        public static string Post(string json)
        {
            ReleasePost();
            if (string.IsNullOrEmpty(json)) return "";
            var why = Check();
            if (why != null) return why;
            var cfg = JsonUtility.FromJson<PostChainCfg>(json);
            if (cfg == null || cfg.passes == null || cfg.passes.Length == 0) return "后处理链没有 pass";
            var chain = new PostChain { cfg = cfg };
            if (cfg.targets != null)
                foreach (var t in cfg.targets)
                {
                    if (string.IsNullOrEmpty(t.name) || t.name == "scene" || t.name == "depth" || t.name == "screen") return "目标名无效：" + t.name;
                    chain.targets[t.name] = new PostTarget { cfg = t };
                }
            chain.inputUniforms = new string[cfg.passes.Length][];
            chain.inputTargets = new string[cfg.passes.Length][];
            chain.disabled = new bool[cfg.passes.Length];
            for (var i = 0; i < cfg.passes.Length; i++)
            {
                var pc = cfg.passes[i];
                if (pc.output != "screen" && !chain.targets.ContainsKey(pc.output ?? "")) return "pass " + i + " 的输出目标不存在：" + pc.output;
                var ins = pc.inputs ?? new string[0];
                chain.inputUniforms[i] = new string[ins.Length];
                chain.inputTargets[i] = new string[ins.Length];
                for (var k = 0; k < ins.Length; k++)
                {
                    var eq = ins[k].IndexOf('=');
                    if (eq <= 0) return "pass " + i + " 的输入格式应为 uniform=目标：" + ins[k];
                    var target = ins[k].Substring(eq + 1);
                    if (target != "scene" && target != "depth" && !chain.targets.ContainsKey(target)) return "pass " + i + " 的输入目标不存在：" + target;
                    chain.inputUniforms[i][k] = ins[k].Substring(0, eq);
                    chain.inputTargets[i][k] = target;
                }
            }
            post = chain;
            return "";
        }

        /// <summary>
        /// 开关当前链中的某个 pass。关闭的 pass 不再执行：输出到普通目标的，该目标清成透明黑（下游读到 0，如关 bloom 后 bloom 贡献为零）；
        /// history 目标保留上一次的结果；输出到 screen 的则画面保持上一个 pass 的结果。成功返回空串。
        /// </summary>
        [Preserve]
        public static string PostEnable(int pass, bool on)
        {
            var chain = post;
            if (chain == null) return "当前没有后处理链";
            if (pass < 0 || pass >= chain.cfg.passes.Length) return "pass 下标越界：" + pass;
            if (chain.disabled[pass] == !on) return "";
            chain.disabled[pass] = !on;
            PostTarget t;
            var output = chain.cfg.passes[pass].output;
            if (!on && output != "screen" && chain.targets.TryGetValue(output, out t) && t.cfg.history == 0) t.fresh = true;
            return "";
        }

        static void ReleasePost()
        {
            if (post == null) return;
            foreach (var t in post.targets.Values)
                for (var i = 0; i < 2; i++)
                    if (t.rts[i] != null) { t.rts[i].Release(); UnityEngine.Object.Destroy(t.rts[i]); t.rts[i] = null; }
            foreach (var pc in post.cfg.passes) bakes.Remove(pc.bind);
            bakes.Remove(post.cfg.shared);
            post = null;
            if (postScene != null) { postScene.Release(); UnityEngine.Object.Destroy(postScene); postScene = null; }
        }

        static RenderTexture PostAlloc(RenderTexture rt, int w, int h, GraphicsFormat fmt, FilterMode filter, string name, out bool created)
        {
            created = false;
            if (rt != null && rt.width == w && rt.height == h && rt.graphicsFormat == fmt) return rt;
            if (rt != null) { rt.Release(); UnityEngine.Object.Destroy(rt); }
            var desc = new RenderTextureDescriptor(w, h, fmt, 0, 1) { msaaSamples = 1, useMipMap = false, autoGenerateMips = false };
            rt = new RenderTexture(desc) { name = name, wrapMode = TextureWrapMode.Clamp, filterMode = filter };
            rt.Create();
            created = true;
            return rt;
        }

        class PostPass : ScriptableRenderPass
        {
            readonly FrameIn frameIn = new FrameIn();

            public PostPass()
            {
                renderPassEvent = RenderPassEvent.BeforeRenderingPostProcessing;
                ConfigureInput(ScriptableRenderPassInput.Depth);
#if !UNITY_6000_0_OR_NEWER
                profilingSampler = new ProfilingSampler("PotGfx.Post");
#endif
            }

#if UNITY_6000_0_OR_NEWER
            class PassData
            {
                public FrameIn input;
                public TextureHandle color, depth, shadow;
            }

            public override void RecordRenderGraph(RenderGraph renderGraph, ContextContainer frameData)
            {
                if (post == null) return;
                var res = frameData.Get<UniversalResourceData>();
                using var builder = renderGraph.AddUnsafePass<PassData>("PotGfx.Post", out var d);
                FillFrameIn(frameIn, frameData);
                d.input = frameIn;
                d.color = res.activeColorTexture;
                d.depth = res.cameraDepthTexture;
                d.shadow = res.mainShadowsTexture;
                builder.UseTexture(d.color, AccessFlags.ReadWrite);
                if (d.depth.IsValid()) builder.UseTexture(d.depth);
                if (d.shadow.IsValid()) builder.UseTexture(d.shadow);
                builder.AllowPassCulling(false);
                builder.AllowGlobalStateModification(true);
                builder.SetRenderFunc((PassData p, UnsafeGraphContext ctx) =>
                {
                    var chain = post;
                    if (chain == null) return;
                    var f = p.input;
                    f.color = p.color;
                    f.depth = p.depth.IsValid() ? (Texture)p.depth : null;
                    f.shadowMap = p.shadow.IsValid() ? (Texture)p.shadow : null;
                    RunPost(chain, CommandBufferHelpers.GetNativeCommandBuffer(ctx.cmd), f);
                });
            }
#else
            public override void Execute(ScriptableRenderContext context, ref RenderingData renderingData)
            {
                var chain = post;
                if (chain == null) return;
                FillFrameIn(frameIn, ref renderingData);
                var cmd = CommandBufferPool.Get("PotGfx.Post");
                RunPost(chain, cmd, frameIn);
                context.ExecuteCommandBuffer(cmd);
                CommandBufferPool.Release(cmd);
            }
#endif
        }

        /// <summary>本帧 scene 输入的来源（none = 没有 pass 读 scene；direct = 直接读相机颜色；swap = 交换 URP 颜色双缓冲；blit = 全屏拷贝），供 RenderStats 观察</summary>
        public static string PostSceneCopy { get; private set; } = "none";

        /// <summary>本帧 scene 输入（相机画面或其拷贝）</summary>
        static Texture postSceneTex;
        /// <summary>交换双缓冲后 screen 的输出贴图（URP 的另一块颜色缓冲）；未交换为 null</summary>
        static RenderTexture postScreenRt;

#if !UNITY_6000_0_OR_NEWER
        static readonly System.Reflection.MethodInfo swapColorBuffer =
            typeof(ScriptableRenderer).GetMethod("SwapColorBuffer", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);
        static readonly object[] swapArgs = new object[1];
#endif

        /// <summary>
        /// 准备 scene 输入。原来每帧都把相机画面全屏 Blit 到 pot_post_scene，再让最后的 pass 写回相机画面（读写不能是同一张）。
        /// 移动端（相机有中间颜色缓冲、非 MSAA、尺寸一致，URP 14）改为不拷贝：
        /// - 没有 pass 输出到 screen：scene 直接读相机颜色缓冲（direct）；
        /// - 否则调 URP 自己的 SwapColorBuffer（FullScreenPass 用的同一套 A/B 双缓冲）：scene 读原来那块 A，screen 写另一块 B，
        ///   之后的 URP 后处理与最终 Blit 都按 cameraColorTargetHandle 取 B（swap）。
        ///   B 里是旧内容，所以第一个写 screen 的 pass 必须整屏覆盖；带混合、被跳过或被关掉时，先补一次 scene → B 的 Blit（见 RunPost）。
        /// 其余情况（桌面、MSAA、直接画到后备缓冲、Unity 6）照旧全屏 Blit 到 RGBA16F。
        /// 不用 CopyTexture：Metal 上它开的是 blit 编码器，IUnityGraphicsMetal.EndCurrentCommandEncoder 不结束它，
        /// 原生插件随后自建渲染编码器会触发 "A command encoder is already encoding to this command buffer"
        /// </summary>
        static void CopyScene(PostChain chain, CommandBuffer cmd, FrameIn f, int W, int H)
        {
            postSceneTex = null;
            postScreenRt = null;
            bool need = false, screen = false;
            for (var i = 0; i < chain.cfg.passes.Length; i++)
            {
                if (chain.disabled[i]) continue;
                if (chain.cfg.passes[i].output == "screen") screen = true;
                foreach (var tn in chain.inputTargets[i])
                    if (tn == "scene") need = true;
            }
            if (!need) { PostSceneCopy = "none"; return; }
            var src = f.colorRt;
            var direct = PotRender.MobileCaps && src != null && src.antiAliasing <= 1 && src.width == W && src.height == H
                         && src.dimension == TextureDimension.Tex2D;
#if !UNITY_6000_0_OR_NEWER
            if (direct && !screen)
            {
                postSceneTex = src;
                PostSceneCopy = "direct";
                return;
            }
            if (direct && swapColorBuffer != null && f.renderer is UniversalRenderer)
            {
                swapArgs[0] = cmd;
                swapColorBuffer.Invoke(f.renderer, swapArgs);
                swapArgs[0] = null;
                var b = f.renderer.cameraColorTargetHandle;
                if (b != null && b.rt != null && b.rt != src && b.rt.width == W && b.rt.height == H)
                {
                    postSceneTex = src;
                    postScreenRt = b.rt;
                    f.color = b.nameID;
                    PostSceneCopy = "swap";
                    return;
                }
                // 没换成（不应发生）：换回去，走拷贝
                swapArgs[0] = cmd;
                swapColorBuffer.Invoke(f.renderer, swapArgs);
                swapArgs[0] = null;
            }
#endif
            bool created;
            postScene = PostAlloc(postScene, W, H, GraphicsFormat.R16G16B16A16_SFloat, FilterMode.Bilinear, "pot_post_scene", out created);
            cmd.Blit(f.color, postScene);
            postSceneTex = postScene;
            PostSceneCopy = "blit";
        }

        static void RunPost(PostChain chain, CommandBuffer cmd, FrameIn f)
        {
            var cam = f.camera;
            var desc = f.desc;
            int W = Mathf.Max(1, desc.width), H = Mathf.Max(1, desc.height);
            bool created;
            rtPtrs.Clear();
            CopyScene(chain, cmd, f, W, H);
            // 交换双缓冲后 color 是 B
            var color = f.color;
            // 交换后 B 还没被整屏写过：第一个写 screen 的 pass 若不能整屏覆盖，先把 scene 拷进去
            var screenPending = postScreenRt != null;

            foreach (var t in chain.targets.Values)
            {
                var c = t.cfg;
                var w = c.width > 0 ? c.width : Mathf.Max(1, Mathf.RoundToInt(W * c.scale));
                var h = c.height > 0 ? c.height : Mathf.Max(1, Mathf.RoundToInt(H * c.scale));
                var fmt = BakeFormat(c.format ?? "rgba16f");
                var filter = c.filter == 0 ? FilterMode.Point : FilterMode.Bilinear;
                for (var i = 0; i < (c.history != 0 ? 2 : 1); i++)
                {
                    t.rts[i] = PostAlloc(t.rts[i], w, h, fmt, filter, "pot_post_" + c.name, out created);
                    if (created) t.fresh = true;
                }
                if (t.fresh)
                {
                    // 新建（含尺寸变化）后清成透明黑：history 目标借此识别“第一帧”
                    for (var i = 0; i < 2; i++)
                        if (t.rts[i] != null) { cmd.SetRenderTarget(t.rts[i]); cmd.ClearRenderTarget(false, true, Color.clear); }
                    t.fresh = false;
                }
            }

            var flipped = f.flipped;
            FrameBuiltins(cam, GL.GetGPUProjectionMatrix(cam.projectionMatrix, flipped), f);
            var shadowMap = ShadowBuiltins(f);
            SetMat("pot_Model", Matrix4x4.identity);
            SetMat("pot_ModelInv", Matrix4x4.identity);
            var nm = Builtin("pot_NormalMatrix", 9);
            for (var i = 0; i < 9; i++) nm[i] = i % 4 == 0 ? 1 : 0;
            var lc = Builtin("pot_LightCount", 4);
            var savedLights = lc[0];
            lc[0] = 0;
            var depth = f.depth;
            Binding shared;
            bakes.TryGetValue(chain.cfg.shared, out shared);
            var quad = BakeQuad();
            var env = PotRender.EnvTexture;
            // GL / Metal：SetRenderTarget 惰性生效（Metal 的渲染通道也是延迟开启），输出贴图需显式交给后端（事件 1）
            var gdt = SystemInfo.graphicsDeviceType;
            var glLike = gdt == GraphicsDeviceType.OpenGLES3 || gdt == GraphicsDeviceType.OpenGLCore || gdt == GraphicsDeviceType.Metal;

            for (var i = 0; i < chain.cfg.passes.Length; i++)
            {
                if (chain.disabled[i]) continue;
                var pc = chain.cfg.passes[i];
                GpuProgram p;
                if (!programs.TryGetValue(pc.program ?? "", out p)) continue;
                Binding b;
                if (!bakes.TryGetValue(pc.bind, out b)) b = emptyBinding;
                postInputs.Clear();
                var us = chain.inputUniforms[i];
                var ts = chain.inputTargets[i];
                for (var k = 0; k < us.Length; k++)
                {
                    var tn = ts[k];
                    Texture tex;
                    if (tn == "scene") tex = postSceneTex;
                    else if (tn == "depth") tex = depth != null ? depth : Texture2D.whiteTexture;
                    else { var t = chain.targets[tn]; tex = t.rts[t.cfg.history != 0 ? t.cur : 0]; }
                    if (tex != null) postInputs[us[k]] = tex;
                }
                PostTarget outT = null;
                RenderTexture outRt = null;
                int ow = W, oh = H;
                if (pc.output != "screen")
                {
                    outT = chain.targets[pc.output];
                    outRt = outT.rts[outT.cfg.history != 0 ? 1 - outT.cur : 0];
                    ow = outRt.width; oh = outRt.height;
                }
                SetVec("pot_ScreenSize", ow, oh, 1f / ow, 1f / oh);
                frame.SetLength(0);
                // GL 上 SetRenderTarget 惰性生效，插件事件时 FBO 仍是相机目标：把输出贴图交给后端自行绑定（事件 1）。
                // 交换双缓冲后 screen 也要显式给：惰性绑定下后端拿到的仍是原来那块（A）
                var evt = 0;
                var explicitRt = outRt != null ? outRt : postScreenRt;
                if (explicitRt != null && glLike)
                {
                    writer.Write(explicitRt.GetNativeTexturePtr().ToInt64());
                    writer.Write(ow);
                    writer.Write(oh);
                    evt = 1;
                }
                var start = (int)frame.Position;
                writer.Write(0);
                var ok = WriteDraw(b, p, quad, 2 | ((pc.blend & 3) << F_BlendShift) | F_NoDepthTest, env, shadowMap, shared, postInputs);
                var len = Finish(ok ? 1 : 0, start);
                if (len <= 0) continue;
                var slot = PotGfx_Submit(frame.GetBuffer(), len);
                if (outRt == null && screenPending)
                {
                    // 第一个写 screen 的 pass：不混合则整屏覆盖 B，混合则先把 scene 拷进 B 再叠
                    if ((pc.blend & 3) != 0) cmd.Blit(postSceneTex, color);
                    screenPending = false;
                }
                if (outRt != null) cmd.SetRenderTarget(outRt);
                else cmd.SetRenderTarget(color, RenderBufferLoadAction.Load, RenderBufferStoreAction.Store);
                cmd.IssuePluginEventAndData(PotGfx_RenderEvent(), evt, (IntPtr)slot);
                if (outT != null && outT.cfg.history != 0) outT.cur = 1 - outT.cur;
            }
            // 交换了但没有 pass 写到 screen（被关掉或没画成）：B 里补上 scene，画面保持链之前的结果
            if (screenPending) cmd.Blit(postSceneTex, color);
            lc[0] = savedLights;
            postInputs.Clear();
        }
    }
}
