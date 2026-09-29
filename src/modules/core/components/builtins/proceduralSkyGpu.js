import * as THREE from 'three';
import { PROCEDURAL_SKY_GLSL } from '../../scene/ProceduralSkyShader.js';
import { resolveMoon } from './skyTime.js';
import { createSkyPaletteUniforms, updateSkyPaletteUniforms } from './skyPalette.js';

// Three r180 WebGLRenderer requires WebGL2 (WebGL1 was removed in r163).
// ShaderMaterial is translated to GLSL ES 3.00, including uint/bitwise cloud noise.
// GPU-generated HDR panorama. Kept live to bypass Three's cached background
// cubemap, while environment prefilter updates are explicitly throttled.
export class ProceduralSkyGenerator {
    constructor() {
        this.target = new THREE.WebGLRenderTarget(2048,1024,{
            type:THREE.HalfFloatType,depthBuffer:false,stencilBuffer:false
        });
        this.target.texture.mapping=THREE.EquirectangularReflectionMapping;
        this.target.texture.colorSpace=THREE.LinearSRGBColorSpace;
        this.target.texture.wrapS=THREE.RepeatWrapping;
        this.environmentTarget = new THREE.WebGLRenderTarget(512,256,{type:THREE.HalfFloatType,depthBuffer:false,stencilBuffer:false});
        this.environmentTarget.texture.mapping=THREE.EquirectangularReflectionMapping;
        this.environmentTarget.texture.colorSpace=THREE.LinearSRGBColorSpace;
        this.scene=new THREE.Scene();
        this.camera=new THREE.Camera();
        this.material=new THREE.ShaderMaterial({
            depthTest:false,depthWrite:false,toneMapped:false,
            uniforms:{ cloudEvolution:{value:0},cloudThickness:{value:3},cloudBacklight:{value:1},moonCloudLight:{value:0},cloudOffset:{value:new THREE.Vector3()},nightFill:{value:0},eclipsesEnabled:{value:1},solarCoverage:{value:0},moonDirection:{value:new THREE.Vector3()},moonRight:{value:new THREE.Vector3()},moonUp:{value:new THREE.Vector3()},moonSize:{value:.52},moonEnabled:{value:1},sun:{value:new THREE.Vector3()},sunColor:{value:new THREE.Color()},
                haze:{value:0.35},brightness:{value:1},clouds:{value:0.25},cloudScale:{value:1},
                sunSize:{value:0.55},sunEnabled:{value:1}, ...createSkyPaletteUniforms() },
            vertexShader:'varying vec2 skyUv; void main(){skyUv=uv;gl_Position=vec4(position.xy,0.,1.);}',
            fragmentShader: PROCEDURAL_SKY_GLSL + `
                varying vec2 skyUv;
                void main(){float lat=(skyUv.y-.5)*3.14159265,lon=(skyUv.x-.5)*6.2831853;
                    gl_FragColor=vec4(gridProceduralSky(vec3(cos(lat)*cos(lon),sin(lat),cos(lat)*sin(lon))),1.);}
            `
        });
        this.mesh=new THREE.Mesh(new THREE.PlaneGeometry(2,2),this.material);
        this.mesh.frustumCulled=false;this.scene.add(this.mesh);
        this.lastEnvironment=-Infinity;
    }
    render(renderer,config,now=0) {
        const u=this.material.uniforms;
        updateSkyPaletteUniforms(u, config.palette);
        u.cloudEvolution.value=config.cloudEvolution ?? 0;
        u.cloudOffset.value.fromArray(config.cloudOffset || [0,0,0]);u.nightFill.value=config.nightFill || 0;
        u.cloudThickness.value=config.cloudThickness ?? 3;u.cloudBacklight.value=config.cloudBacklight ?? 1;u.moonCloudLight.value=config.moonCloudLight || 0;
        u.sun.value.fromArray(config.sun);u.sunColor.value.fromArray(config.sunColor);
        for(const key of ['haze','brightness','clouds','cloudScale','sunSize'])u[key].value=config[key];
        u.sunEnabled.value=config.enabled?1:0;
        u.eclipsesEnabled.value=config.eclipsesEnabled===false?0:1;u.solarCoverage.value=config.solarCoverage || 0;
        const moon=config.moon || resolveMoon({});
        u.moonRight.value.fromArray(moon.right || [1,0,0]);u.moonUp.value.fromArray(moon.up || [0,0,1]);
        u.moonDirection.value.fromArray(moon.direction);u.moonSize.value=moon.size;u.moonEnabled.value=moon.enabled?1:0;
        const target=renderer.getRenderTarget(),xr=renderer.xr.enabled,autoClear=renderer.autoClear;
        const face=renderer.getActiveCubeFace(),mip=renderer.getActiveMipmapLevel();
        try{
            renderer.xr.enabled=false;renderer.autoClear=true;
            renderer.setRenderTarget(this.target);renderer.render(this.scene,this.camera);
            if(now-this.lastEnvironment>=1 || now===0){
                renderer.setRenderTarget(this.environmentTarget);renderer.render(this.scene,this.camera);
                this.environmentTarget.texture.needsPMREMUpdate=true;this.lastEnvironment=now;
            }
        }finally{
            renderer.setRenderTarget(target,face,mip);renderer.xr.enabled=xr;renderer.autoClear=autoClear;
        }

        return this.target.texture;
    }
    dispose(){this.mesh.geometry.dispose();this.material.dispose();this.target.texture.dispose();this.target.dispose();this.environmentTarget.texture.dispose();this.environmentTarget.dispose();}
}
