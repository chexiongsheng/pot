// 调色（原版 nA）：色差、ADS 边缘柔化、bloom/污渍/光斑、镜头眩光、曝光、ACES↔AgX、分离色调、S 曲线、
// 饱和度、暗角、受伤红边、淡出；另加雷电（原版在天空云层与体积光环境项里，这里按深度在后处理叠加）。
// 输出 sRGB 编码值（a = 亮度）到 rgba8 目标，供 final 做 FXAA
#include <pot/post>
#include <pot/lit>
#include "common.glsl"
uniform sampler2D tScene, tLow, tBloom, tBlur, tStreak, tDirt, tDepth, tVol;
uniform vec3 uSunCol, uFlashDir;
uniform float uBloom, uDirt, uStreak, uFlare, uCA, uVignette;
uniform float uDamage, uLowHealth, uAds, uFlash, uFade, uSaturation, uThunder, uAgxMix;
uniform float uLookPower, uLookSat;
uniform float uVol;  // 体积光强度（0 = 关闭，vol pass 也会被跳过）
out vec4 fragColor;

const mat3 SL_REC2020_TO_SRGB = mat3(vec3(1.6605, -0.1246, -0.0182), vec3(-0.5876, 1.1329, -0.1006), vec3(-0.0728, -0.0083, 1.1187));
const mat3 SL_SRGB_TO_REC2020 = mat3(vec3(0.6274, 0.0691, 0.0164), vec3(0.3293, 0.9195, 0.0880), vec3(0.0433, 0.0113, 0.8956));
vec3 slAgxContrast(vec3 x) { vec3 x2 = x * x; vec3 x4 = x2 * x2; return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232; }
vec3 slAgx(vec3 color) {
  const mat3 inset = mat3(vec3(0.856627153315983, 0.137318972929847, 0.11189821299995), vec3(0.0951212405381588, 0.761241990602591, 0.0767994186031903), vec3(0.0482516061458583, 0.101439036467562, 0.811302368396859));
  const mat3 outset = mat3(vec3(1.1271005818144368, -0.1413297634984383, -0.14132976349843826), vec3(-0.11060664309660323, 1.157823702216272, -0.11060664309660294), vec3(-0.016493938717834573, -0.016493938717834257, 1.2519364065950405));
  const float minEv = -12.47393, maxEv = 4.026069;
  color = inset * (SL_SRGB_TO_REC2020 * color);
  color = clamp((log2(max(color, 1e-10)) - minEv) / (maxEv - minEv), 0.0, 1.0);
  color = slAgxContrast(color);
  float l = dot(color, vec3(0.2126, 0.7152, 0.0722));
  color = pow(max(color, vec3(0.0)), vec3(uLookPower));
  color = l + (color - l) * uLookSat;
  color = outset * color;
  color = pow(max(color, vec3(0.0)), vec3(2.2));
  return clamp(SL_REC2020_TO_SRGB * color, 0.0, 1.0);
}
vec3 slRRTODT(vec3 v) { vec3 a = v * (v + 0.0245786) - 0.000090537; vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081; return a / b; }
vec3 slAces(vec3 c) {
  const mat3 inM = mat3(vec3(0.59719, 0.07600, 0.02840), vec3(0.35458, 0.90834, 0.13383), vec3(0.04823, 0.01566, 0.83777));
  const mat3 outM = mat3(vec3(1.60475, -0.10208, -0.00327), vec3(-0.53108, 1.10813, -0.07276), vec3(-0.07367, -0.00605, 1.07602));
  return clamp(outM * slRRTODT(inM * (c * 1.3)), 0.0, 1.0);
}

float uAspect;

vec3 flare(vec2 uv, vec2 sun, float vis) {
  vec2 asp = vec2(uAspect, 1.0);
  vec2 p = (uv - 0.5) * asp, s = (sun - 0.5) * asp;
  vec2 dv = p - s;
  float r = length(dv);
  vec3 c = vec3(0.0);
  float ang = atan(dv.y, dv.x);
  float spikes = pow(abs(cos(ang * 3.0 + 0.4)), 24.0) + 0.6 * pow(abs(cos(ang * 4.0 - 1.1)), 40.0);
  c += uSunCol * (0.020 / (r * r * 9.0 + 0.010) + 0.10 * exp(-r * 3.2));
  c += uSunCol * spikes * 0.30 * exp(-r * 5.5);
  vec3 g = vec3(0.0);
  float k0 = length(p + s * 0.38); g += vec3(0.30, 0.75, 0.55) * smoothstep(0.085, 0.06, k0) * 0.050;
  float k1 = length(p + s * 0.82); g += vec3(0.85, 0.45, 0.25) * smoothstep(0.045, 0.030, k1) * 0.075;
  float k2 = length(p + s * 1.35); g += vec3(0.35, 0.50, 0.95) * smoothstep(0.17, 0.12, k2) * (0.4 + 0.6 * smoothstep(0.05, 0.16, k2)) * 0.040;
  float k3 = length(p - s * 0.45); g += vec3(0.80, 0.70, 0.35) * smoothstep(0.030, 0.018, k3) * 0.060;
  float hr = length(p + s * 0.15);
  g += vec3(0.45, 0.55, 0.85) * exp(-pow((hr - 0.52) * 16.0, 2.0)) * 0.035 * smoothstep(0.1, 0.5, length(s));
  c += g * uSunCol * 2.4;
  return c * vis;
}

void main() {
  uAspect = pot_ScreenSize.x * pot_ScreenSize.w;
  vec2 c = vUv - 0.5;
  float r2 = dot(c * vec2(uAspect, 1.0), c * vec2(uAspect, 1.0)) / (0.25 * (uAspect * uAspect + 1.0));
  vec4 ad = texture(tAdapt, vec2(0.5));
  // 受伤：按通道错位。重伤（uDamage 0.25 起到 0.6）才逐步错位全分辨率画面，显得撕裂；其余部分与镜头色差一样
  // 只错位低频。否则受伤余量（暂停时停在小值上）的亚像素错位会让瓦楞墙出现红蓝摩尔纹
  float tear = smoothstep(0.25, 0.6, uDamage);
  vec2 hit = c * r2 * (uDamage * 0.006 * tear);
  vec3 col = vec3(texture(tScene, vUv + hit).r, texture(tScene, vUv).g, texture(tScene, vUv - hit).b);
  // 镜头色差：只错位 1/4 分辨率模糊图（bloom 降采样 d1）的低频部分。直接错位全分辨率画面时，边缘偏移约半像素，
  // 瓦楞板这类 2~3 像素周期的细纹 R、B 恰好反相，会变成红蓝彩色摩尔纹
  vec2 off = c * r2 * (uCA + uDamage * 0.006 * (1.0 - tear));
  vec3 lo = texture(tLow, vUv).rgb;
  col.r += texture(tLow, vUv + off).r - lo.r;
  col.b += texture(tLow, vUv - off).b - lo.b;
  col = max(col, vec3(0.0));
  if (uVol > 0.0) col += texture(tVol, vUv).rgb * uVol;

  // 雷电：天空按闪电方向照亮云层，地面按雾量整体提亮（原版体积光环境项 ×(1 + thunder × 1.5)）
  if (uThunder > 0.0) {
    float raw = texture(tDepth, vUv).r;
    vec3 dir = pot_ViewDir(vUv);
    if (pot_IsSky(raw)) {
      float fl = uThunder * pow(max(dot(dir, uFlashDir), 0.0), 5.0);
      col += vec3(0.55, 0.68, 1.0) * fl * (0.4 + 1.6 * smoothstep(0.0, 0.5, dir.y)) * 1.6;
      col += pot_Fog.rgb * uThunder * 0.5;
    } else {
      vec3 wp = pot_WorldPos(vUv, raw);
      col += pot_Fog.rgb * uThunder * 0.9 * (1.0 - pot_FogFactor(wp));
    }
  }

  vec3 soft = texture(tBlur, vUv).rgb;
  col = mix(col, soft, uAds * 0.75 * smoothstep(0.22, 0.85, r2));
  vec3 bloom = texture(tBloom, vUv).rgb;
  vec3 dirt = texture(tDirt, vUv).rgb;
  col = mix(col, bloom, uBloom);
  col += bloom * dirt * uDirt;
  col += texture(tStreak, vUv).rgb * vec3(0.45, 0.62, 1.0) * uStreak;
  vec3 sun = sunScreen();
  float vis = ad.g * sun.z;
  if (vis > 0.002) col += flare(vUv, sun.xy, vis) * uFlare * (1.0 + dirt * 1.5);
  col *= slExposure();
  col += vec3(1.0, 0.97, 0.9) * uFlash * 2.5;
  col = mix(slAces(col), slAgx(col), uAgxMix);

  float l = luma(col);
  vec3 sh = vec3(0.80, 1.01, 1.13), hi = vec3(1.07, 1.0, 0.90);
  col *= mix(sh, hi, smoothstep(0.03, 0.55, l));
  col = mix(col, col * col * (3.0 - 2.0 * col), 0.22);
  col = col * 0.988 + vec3(0.006, 0.0085, 0.011);
  float sat = uSaturation * (1.0 - 0.65 * uLowHealth) * (1.0 - 0.5 * uDamage);
  l = luma(col);
  col = mix(vec3(l), col, sat);
  float vig = uVignette + uLowHealth * 0.55 + uAds * 0.22;
  float vr = smoothstep(0.15 - uAds * 0.08, 1.05, r2);
  col *= 1.0 - vig * vr * vr * (3.0 - 2.0 * vr);
  float edge = smoothstep(0.18, 1.0, r2);
  col = mix(col, vec3(0.55, 0.02, 0.01) * (0.35 + l), clamp(uDamage * edge * 0.85 + uLowHealth * edge * edge * 0.25 * (0.75 + 0.25 * sin(pot_Time.x * 5.0)), 0.0, 1.0));
  col *= 1.0 - uFade;
  col = toSRGB(clamp(col, 0.0, 1.0));
  fragColor = vec4(col, dot(col, vec3(0.299, 0.587, 0.114)));
}
