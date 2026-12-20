// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
const number = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
export function resolveSkyTime(properties, elapsed = 0) {
    const duration = THREE.MathUtils.clamp(number(properties.skyDayMinutes,20),1,1440)*60;
    const hour = THREE.MathUtils.euclideanModulo(number(properties.skyTimeOfDay,12)
        + (properties.skyCycle === true ? Math.max(0,elapsed)*24/duration : 0),24);
    const angle=(hour-6)*Math.PI/12;
    const bearing=THREE.MathUtils.degToRad(number(properties.skyNorth,0));
    const sun=new THREE.Vector3(Math.cos(angle)*Math.cos(bearing),Math.sin(angle),Math.cos(angle)*Math.sin(bearing));
    const daylight=THREE.MathUtils.smoothstep(sun.y,-0.08,0.2);
    const warm=1-THREE.MathUtils.smoothstep(sun.y,0,0.35);
    return {hour,direction:{x:-sun.x,y:-sun.y,z:-sun.z},
        sunlight:THREE.MathUtils.smoothstep(sun.y,-0.015,0.12),
        ambient:0.025+daylight*0.975,
        tint:new THREE.Color(1,1-warm*.68,1-warm*.9)};
}

export const MOON_DEFAULTS = Object.freeze({
    moonEnabled:true,moonCycleDays:29.53,moonAgeDays:10,
    moonInclination:5.1,moonOrbitRotation:0,moonSize:0.52,skyYearDay:0,skyYearDays:365.25
});
export function resolveMoon(properties,elapsed=0) {
    const period=THREE.MathUtils.clamp(number(properties.moonCycleDays,29.53),2,365);
    const daySeconds=THREE.MathUtils.clamp(number(properties.skyDayMinutes,20),1,1440)*60;
    const days=properties.skyCycle===true ? Math.max(0,elapsed)/daySeconds : 0;
    const phase=THREE.MathUtils.euclideanModulo(number(properties.moonAgeDays,10)/period+days/period,1);
    const solarAngle=(resolveSkyTime(properties,elapsed).hour-6)*Math.PI/12;
    // Synodic orbit: lunar elongation changes independently of the daily sky
    // rotation, so moonrise drifts later and the moon can be visible by day.
    const elongation=phase*Math.PI*2;
    const inclination=THREE.MathUtils.degToRad(number(properties.moonInclination,5.1));
    const node=THREE.MathUtils.degToRad(number(properties.moonOrbitRotation,0));
    const yearDays=THREE.MathUtils.clamp(number(properties.skyYearDays,365.25),30,10000);
    const solarLongitude=(number(properties.skyYearDay,0)+days)*Math.PI*2/yearDays;
    const latitude=Math.sin(elongation+solarLongitude-node)*inclination;
    const angle=solarAngle+elongation;
    const moon=new THREE.Vector3(Math.cos(angle)*Math.cos(latitude),Math.sin(angle)*Math.cos(latitude),Math.sin(latitude));
    const bearing=THREE.MathUtils.degToRad(number(properties.skyNorth,0));
    const axis=new THREE.Vector3(0,1,0);
    // Carry the lunar texture frame around the orbit instead of rebuilding it
    // from world-up, which becomes singular and flips at the zenith.
    const right=new THREE.Vector3(-Math.sin(angle),Math.cos(angle),0);
    const up=new THREE.Vector3().crossVectors(moon,right).normalize();
    moon.applyAxisAngle(axis,-bearing);
    right.applyAxisAngle(axis,-bearing);up.applyAxisAngle(axis,-bearing);
    return {direction:moon.toArray(),right:right.toArray(),up:up.toArray(),phase,
        size:THREE.MathUtils.clamp(number(properties.moonSize,.52),.1,179),enabled:properties.moonEnabled!==false};
}
