/* ═══════════════════════════════════════════════════════════════════
   NEURAL GL SHADERS — shared by the WebGL worker (neuralGL.worker) and
   its main-thread fallback (NeuralMeshGLInline): one source, no drift.
   ═══════════════════════════════════════════════════════════════════ */

export const themeColorHex = (theme: string) =>
  theme === 'redteam' ? '#ff0033' : theme === 'light' ? '#0066cc' : '#00d4ff';

export const nodeVertexShader = /* glsl */ `
  attribute float aOpacity;
  attribute float aSize;
  varying float vOpacity;
  varying float vDist;

  void main() {
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mvPosition;

    // Size attenuation with depth
    float size = aSize * (300.0 / -mvPosition.z);
    gl_PointSize = clamp(size, 1.0, 12.0);

    vOpacity = aOpacity;
    vDist = -mvPosition.z;
  }
`;

export const nodeFragmentShader = /* glsl */ `
  uniform vec3 uColor;
  uniform float uBoost;
  uniform float uMinAlpha;
  varying float vOpacity;
  varying float vDist;

  void main() {
    float d = length(gl_PointCoord - vec2(0.5));
    if (d > 0.5) discard;

    // Soft glow falloff - brighter core, softer edge
    float core = smoothstep(0.5, 0.0, d);
    float glow = exp(-d * 4.0) * 0.8;

    // Subtle shallow-DOF: distant nodes drift toward soft bokeh (hard core
    // recedes, glow spreads), as if shot through a fast lens focused on the
    // mid layer. Kept gentle so the network silhouette reads the same.
    float defocus = smoothstep(4.0, 16.0, vDist);
    core *= (1.0 - defocus * 0.5);
    glow *= (1.0 + defocus * 0.6);

    float alpha = (core + glow) * vOpacity;

    // Depth-based fog
    float fog = smoothstep(25.0, 5.0, vDist);
    alpha *= fog;

    // Light-mode boost to stay visible on pale backgrounds
    alpha = clamp(alpha * uBoost, 0.0, 1.0);
    // Minimum alpha floor for light-mode (keeps particles visible on white)
    alpha = max(alpha, uMinAlpha * core * fog);

    gl_FragColor = vec4(uColor * (1.0 + glow * 0.5), alpha);
  }
`;

// ═══════════════════════════════════════════════════════════════════
//  AESTHETIC WAVE — crests only, no filled disc ("lake")
// ═══════════════════════════════════════════════════════════════════

export const gridVertexShader = /* glsl */ `
  varying vec2 vUv;
  varying float vCrest;
  varying float vDist;
  uniform float uTime;
  uniform vec2 uPointer;

  void main() {
    vUv = uv;
    vec3 pos = position;
    float t = uTime;
    float x = position.x;
    float y = position.y;

    float w1 = sin(x * 0.28 + t * 0.72) * 1.15;
    float w2 = sin(y * 0.18 - t * 0.48 + x * 0.06) * 0.72;
    float w3 = sin((x * 0.7 + y) * 0.48 + t * 1.15) * 0.32;
    float w4 = sin(x * 1.15 - y * 0.7 + t * 1.9) * 0.14;

    vec2 gc = uv - 0.5;
    float pDist = length(gc - uPointer);
    float ripple = exp(-pDist * 3.4) * sin(t * 2.8 - pDist * 16.0) * 0.55;

    float h = w1 + w2 + w3 + w4 + ripple;
    pos.y += h * 0.45;
    pos.z += h * 0.22;
    vCrest = clamp(h * 0.5 + 0.38, 0.0, 1.0);
    vDist = length(uv - 0.5) * 2.0;

    gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
  }
`;

export const gridFragmentShader = /* glsl */ `
  varying vec2 vUv;
  varying float vCrest;
  varying float vDist;
  uniform vec3 uColor;
  uniform float uTime;
  uniform vec2 uPointer;
  uniform float uOpacity;

  void main() {
    // Ribbon: dissolve the top into void, keep sides soft. No floor horizon.
    float band = smoothstep(0.0, 0.12, vUv.y) * smoothstep(0.82, 0.36, vUv.y);
    float sides = smoothstep(0.0, 0.08, vUv.x) * smoothstep(1.0, 0.92, vUv.x);
    float fade = band * sides;

    float foam = pow(smoothstep(0.48, 0.92, vCrest), 1.2);
    float ridges = 1.0 - smoothstep(0.0, 0.07, abs(fract(vCrest * 4.2) - 0.5));
    ridges *= smoothstep(0.35, 0.7, vCrest);

    vec2 drift = vUv + vec2(uTime * 0.01, 0.0);
    float cx = abs(fract(drift.x * 3.2) - 0.5);
    float cables = (1.0 - smoothstep(0.0, 0.012, cx)) * 0.12 * foam;

    float alpha = (foam * 0.55 + ridges * 0.85 + cables) * fade;
    alpha *= uOpacity;

    vec3 magenta = vec3(1.0, 0.16, 0.42);
    vec3 col = mix(mix(uColor, magenta, 0.42) * 0.7, uColor * 1.35, foam);

    gl_FragColor = vec4(col, alpha);
  }
`;
