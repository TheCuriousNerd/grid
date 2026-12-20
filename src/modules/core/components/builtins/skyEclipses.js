// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';

// Area fraction of the luminous angular disc hidden by an occulting disc.
export function discCoverage(radius, occulterRadius, separation) {
    const r=Math.max(0,radius), m=Math.max(0,occulterRadius), d=Math.max(0,separation);
    if (!Number.isFinite(r+m+d) || r===0 || m===0 || d>=r+m) return 0;
    if(d<=Math.abs(r-m)) return Math.min(1,m*m/(r*r));
    const a=Math.acos(THREE.MathUtils.clamp((d*d+r*r-m*m)/(2*d*r),-1,1));
    const b=Math.acos(THREE.MathUtils.clamp((d*d+m*m-r*r)/(2*d*m),-1,1));
    const lens=r*r*a+m*m*b-.5*Math.sqrt(Math.max(0,(-d+r+m)*(d+r-m)*(d-r+m)*(d+r+m)));
    return THREE.MathUtils.clamp(lens/(Math.PI*r*r),0,1);
}
export function solarEclipseCoverage(sun,moon,sunSize=.55,enabled=true) {
    if(!enabled || !moon?.enabled || sun[1]<=0 || moon.direction[1]<=0) return 0;
    const a=new THREE.Vector3().fromArray(sun).normalize(),b=new THREE.Vector3().fromArray(moon.direction).normalize();
    return discCoverage(THREE.MathUtils.degToRad(sunSize/2),THREE.MathUtils.degToRad(moon.size/2),a.angleTo(b));
}
// Reference sphere illumination used to verify the shader's phase convention.
export function moonIllumination(normal,sun) {
    return Math.max(0,new THREE.Vector3().fromArray(normal).normalize().dot(new THREE.Vector3().fromArray(sun).normalize()));
}

// Reflected lunar light: phase, horizon fade, and the same approximate Earth
// shadow radii used by the visible moon shader. Disc size is artistic only.
export function resolveMoonlight(sun, moon, eclipses = true) {
    if (!moon?.enabled) return 0;
    const s=new THREE.Vector3().fromArray(sun).normalize();
    const m=new THREE.Vector3().fromArray(moon.direction).normalize();
    const phase=(1-THREE.MathUtils.clamp(s.dot(m),-1,1))/2;
    const altitude=THREE.MathUtils.smoothstep(m.y,0,.18);
    const separation=THREE.MathUtils.radToDeg(m.angleTo(s.clone().negate()));
    const radius=Math.max(.001,moon.size/2);
    const umbra=eclipses ? discCoverage(radius,.67,separation) : 0;
    const penumbra=eclipses ? discCoverage(radius,1.02,separation) : 0;
    return phase*phase*altitude*(1-.55*penumbra)*(1-.98*umbra);
}
