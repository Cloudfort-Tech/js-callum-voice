// Copyright Cloudfort. All Rights Reserved.

/**
 * Spatial field — mirrors `Callum.Voice.Audio.SpatialField` (.NET) and the
 * served `callum-v2.js`: distance attenuation plus an equal-power azimuth
 * pan, relative to where the listener looks. The resulting left/right gains
 * are pushed to the playback AudioWorklet, which slews between them.
 */
export interface SpatialFieldOptions {
  /** Full level within this distance. Default 1 */
  minDistance?: number;
  /** Fully attenuated beyond this distance. Default 60 */
  maxDistance?: number;
}

export interface SpatialGains {
  left: number;
  right: number;
  distance: number;
}

export class SpatialField {
  minDistance: number;
  maxDistance: number;
  x = 0;
  y = 0;
  z = 0;
  yawRadians = 0;

  constructor(options?: SpatialFieldOptions) {
    const o = options || {};
    this.minDistance = o.minDistance === undefined ? 1 : o.minDistance;
    this.maxDistance = o.maxDistance === undefined ? 60 : o.maxDistance;
  }

  set(x: number, y: number, z: number): void {
    this.x = x;
    this.y = y;
    this.z = z;
  }

  setYaw(radians: number): void {
    this.yawRadians = radians;
  }

  /** Per-peer playback gains for a source position in this field. */
  gainsFor(px: number, py: number, pz: number, sourceGain?: number): SpatialGains {
    const dx = px - this.x;
    const dy = py - this.y;
    const dz = pz - this.z;
    const dist = Math.max(this.minDistance, Math.sqrt(dx * dx + dy * dy + dz * dz));
    const span = Math.max(0.001, this.maxDistance - this.minDistance);
    const falloff = Math.min(1, Math.max(0, 1 - (dist - this.minDistance) / span));

    const forward = dx * Math.sin(this.yawRadians) + dz * Math.cos(this.yawRadians);
    const right = dx * Math.cos(this.yawRadians) - dz * Math.sin(this.yawRadians);
    const azimuth = Math.atan2(right, Math.abs(forward) < 1e-4 ? 1e-4 : forward);
    const t = Math.min(1, Math.max(0, 0.5 + (azimuth / Math.PI) * 0.5));

    const master = falloff * Math.min(2, Math.max(0, sourceGain === undefined ? 1 : sourceGain));
    return {
      left: master * Math.cos(t * Math.PI * 0.5),
      right: master * Math.sin(t * Math.PI * 0.5),
      distance: dist,
    };
  }
}
