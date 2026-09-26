import { skyHorizonVisibility } from './skyHorizon.js';
import * as THREE from 'three';

export const PROCEDURAL_SKY_DEFAULTS = Object.freeze({
    skyMode: 'none', skyHaze: 0.35, skyBrightness: 1,
    skyCloudAnimate: true, skyCloudSpeed: .02, skyCloudWind: 0, skyCloudLightAttenuation: .8,
    skyClouds: 0.25, skyCloudScale: 1, skySunSize: 0.55, skyEnvironment: true
});
const finite = (value, fallback, min, max) => Number.isFinite(Number(value))
    ? THREE.MathUtils.clamp(Number(value), min, max) : fallback;
export function skyConfiguration(properties, direction, elapsed = 0) {
    const sun = new THREE.Vector3(-direction.x, -direction.y, -direction.z);
    if (!Number.isFinite(sun.lengthSq()) || sun.lengthSq() < 1e-10) sun.set(0.4, 0.8, 0.3);
    sun.normalize();
    return {
        cloudOffset: properties.skyCloudAnimate === false ? [0,0,0] : [
            Math.cos(finite(properties.skyCloudWind,0,-36000,36000)*Math.PI/180)*elapsed*finite(properties.skyCloudSpeed,.02,0,10),0,
            Math.sin(finite(properties.skyCloudWind,0,-36000,36000)*Math.PI/180)*elapsed*finite(properties.skyCloudSpeed,.02,0,10)],
        sun: sun.toArray(), enabled: properties.sunEnabled !== false,
        haze: finite(properties.skyHaze, 0.35, 0, 1),
        brightness: finite(properties.skyBrightness, 1, 0, 4),
        clouds: finite(properties.skyClouds, 0.25, 0, 1),
        cloudScale: finite(properties.skyCloudScale, 1, 0.25, 4),
        sunSize: finite(properties.skySunSize, 0.55, 0.25, 179),
        sunColor: new THREE.Color(properties.keyColor || '#ffffff').toArray()
    };
}
function noise(x, y, z) {
    const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
    const smooth = v => v * v * (3 - 2 * v);
    const fx = smooth(x - ix), fy = smooth(y - iy), fz = smooth(z - iz);
    const hash = (a, b, c) => {
        let n = Math.imul(a, 73856093) ^ Math.imul(b, 19349663) ^ Math.imul(c, 83492791);
        n = Math.imul(n ^ n >>> 16, 0x45d9f3b); n ^= n >>> 16;
        return (n >>> 0) / 4294967295;
    };
    const mix = THREE.MathUtils.lerp;
    return mix(mix(mix(hash(ix,iy,iz), hash(ix+1,iy,iz), fx),
        mix(hash(ix,iy+1,iz), hash(ix+1,iy+1,iz), fx), fy),
    mix(mix(hash(ix,iy,iz+1), hash(ix+1,iy,iz+1), fx),
        mix(hash(ix,iy+1,iz+1), hash(ix+1,iy+1,iz+1), fx), fy), fz);
}
// A continuous directional function makes longitude wrapping and poles seamless.
// Values remain linear HDR so the same sky can illuminate PBR materials.
export function sampleProceduralSky(x, y, z, config, pixelAngle = 0.003) {
    const mix = THREE.MathUtils.lerp, smooth = THREE.MathUtils.smoothstep;
    const altitude = config.sun[1];
    const day = smooth(altitude, -0.16, 0.12);
    const dusk = (1 - smooth(Math.abs(altitude), 0.04, 0.4)) * day;
    const horizon = Math.exp(-Math.max(y, 0) * mix(8, 2.2, config.haze));
    const alignment = Math.max(0, x*config.sun[0] + y*config.sun[1] + z*config.sun[2]);
    const glow = Math.pow(alignment, mix(32, 5, config.haze));
    const top = [mix(0.002,0.08,day), mix(0.004,0.27,day), mix(0.012,0.65,day)];
    const edge = [mix(0.012,0.63,day), mix(0.015,0.75,day)*(1-dusk*0.55), mix(0.03,0.9,day)*(1-dusk*0.82)];
    let color = top.map((v,i) => mix(v,edge[i],horizon));
    const groundBlend = 1-skyHorizonVisibility(y);
    color = color.map((v,i) => mix(v, [0.075,0.065,0.055][i]*day+0.002, groundBlend));
    if (config.clouds > 0 && y > 0) {
        const scale = config.cloudScale * 5;
        const n = noise(x*scale,y*scale*0.7,z*scale)*0.65
            + noise(x*scale*2.7,y*scale*1.9,z*scale*2.7)*0.25
            + noise(x*scale*7.1,y*scale*5,z*scale*7.1)*0.1;
        const cloud = smooth(n, 0.8-config.clouds*0.6, 0.98-config.clouds*0.6)
            * smooth(y,0,0.12);
        color = color.map((v,i) => mix(v, mix(0.018,0.8+n*0.5,day)*mix(1,edge[i],dusk*0.65),cloud));
    }
    if (config.enabled) {
        const angle = Math.acos(THREE.MathUtils.clamp(alignment, -1, 1));
        const radius = config.sunSize * Math.PI / 360;
        const disc = 1-smooth(angle, Math.max(0,radius-pixelAngle), radius+pixelAngle);
        const visible = skyHorizonVisibility(y);
        color = color.map((v,i) => v + visible * config.sunColor[i]
            * (disc*12 + glow*day*(0.08+config.haze*0.3)*[1,1-dusk*0.5,1-dusk*0.85][i]));
    }
    return color.map(v => v*config.brightness);
}
export function createProceduralSkyTexture(config, width = 1024, height = 512) {
    const data = new Uint16Array(width*height*4);
    for (let j=0;j<height;j++) {
        const latitude = ((j+0.5)/height-0.5)*Math.PI;
        const y = Math.sin(latitude), radius = Math.cos(latitude);
        for (let i=0;i<width;i++) {
            const longitude = ((i+0.5)/width-0.5)*Math.PI*2;
            const color = sampleProceduralSky(radius*Math.cos(longitude),y,radius*Math.sin(longitude),config,Math.PI/height);
            const offset = (j*width+i)*4;
            for (let c=0;c<3;c++) data[offset+c] = THREE.DataUtils.toHalfFloat(color[c]);
            data[offset+3] = THREE.DataUtils.toHalfFloat(1);
        }
    }
    const texture = new THREE.DataTexture(data,width,height,THREE.RGBAFormat,THREE.HalfFloatType);
    texture.mapping = THREE.EquirectangularReflectionMapping;
    texture.colorSpace = THREE.LinearSRGBColorSpace;
    texture.minFilter = texture.magFilter = THREE.LinearFilter;
    texture.wrapS = THREE.RepeatWrapping;
    texture.needsUpdate = true;
    return texture;
}
