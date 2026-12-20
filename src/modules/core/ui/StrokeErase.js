// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import * as THREE from 'three';
import { MAX_STROKE_POINTS, normalizeStrokeData } from '../entities/default/StrokeEntity.js';

// Cut each connected center-line segment against a world-space eraser sphere.
// New boundary points and explicit breaks keep survivors disconnected and keep
// the original entity/transform/ownership intact.
export function cutStroke(data, matrixWorld, center, eraserRadius, wholeStroke = false) {
    const {points, breaks, width}=normalizeStrokeData(data);
    const scale=new THREE.Vector3().setFromMatrixScale(matrixWorld);
    const radius=eraserRadius+width*Math.max(Math.abs(scale.x),Math.abs(scale.y),Math.abs(scale.z))/2;
    const world=points.map(point=>point.clone().applyMatrix4(matrixWorld));
    const inverse=matrixWorld.clone().invert();
    const fragments=[];
    let fragment=[],changed=false;
    const finish=()=>{if(fragment.length)fragments.push(fragment);fragment=[];};
    const add=point=>{if(!fragment.length || fragment.at(-1).distanceToSquared(point)>1e-12)fragment.push(point);};
    for(let i=0;i<world.length;i++) {
        if(i===0 || breaks.has(i)) {
            finish();
            if(world[i].distanceTo(center)>radius) add(world[i]); else changed=true;
            continue;
        }
        const a=world[i-1], b=world[i], delta=b.clone().sub(a), offset=a.clone().sub(center);
        const aa=delta.lengthSq(), bb=2*offset.dot(delta), cc=offset.lengthSq()-radius*radius;
        const discriminant=bb*bb-4*aa*cc;
        if(aa<1e-14 || discriminant<=0) { if(b.distanceTo(center)>radius) add(b);else{changed=true;finish();}continue; }
        const enter=Math.max(0,(-bb-Math.sqrt(discriminant))/(2*aa));
        const exit=Math.min(1,(-bb+Math.sqrt(discriminant))/(2*aa));
        if(enter>=exit || exit<=0 || enter>=1) {add(b);continue;}
        changed=true;
        if(enter>0) {add(a);add(a.clone().addScaledVector(delta,enter));}
        finish();
        if(exit<1) {add(a.clone().addScaledVector(delta,exit));add(b);}
    }
    finish();
    if(!changed)return undefined;
    if(wholeStroke)return null;
    if(!fragments.length)return null;
    const total=fragments.reduce((sum,part)=>sum+part.length,0);
    // Refuse an over-budget cut rather than joining across an erased gap or
    // dropping untouched sections. The gesture can still affect other strokes.
    if(total>MAX_STROKE_POINTS)return undefined;
    const strokePoints=[],strokeBreaks=[];
    for(const part of fragments) {
        if(strokePoints.length)strokeBreaks.push(strokePoints.length);
        for(const point of part)strokePoints.push(point.clone().applyMatrix4(inverse).toArray());
    }
    return {...data,strokePoints,strokeBreaks};
}
