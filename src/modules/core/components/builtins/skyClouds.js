// Matching integer lattice hash on CPU/GPU keeps moving light occlusion aligned
// with the visible cloud field without a GPU readback.
export const CLOUD_GLSL = `
float gridCloudHash(ivec3 p) {
    uint h=uint(p.x)*1597334677u ^ uint(p.y)*3812015801u ^ uint(p.z)*2798796415u;
    h=(h^(h>>16u))*2146121005u; h=(h^(h>>15u))*2221713035u; h^=h>>16u;
    return float(h>>8u)/16777216.;
}
float gridCloudNoise(vec3 p) {
    ivec3 i=ivec3(floor(p));vec3 f=fract(p);f=f*f*(3.-2.*f);
    return mix(mix(mix(gridCloudHash(i),gridCloudHash(i+ivec3(1,0,0)),f.x),
        mix(gridCloudHash(i+ivec3(0,1,0)),gridCloudHash(i+ivec3(1,1,0)),f.x),f.y),
        mix(mix(gridCloudHash(i+ivec3(0,0,1)),gridCloudHash(i+ivec3(1,0,1)),f.x),
        mix(gridCloudHash(i+ivec3(0,1,1)),gridCloudHash(i+ivec3(1,1,1)),f.x),f.y),f.z);
}
float gridCloudField(vec3 p) {
    return gridCloudNoise(p)*.55+gridCloudNoise(p*2.03+5.)*.27
        +gridCloudNoise(p*4.11+11.)*.13+gridCloudNoise(p*8.21)*.05;
}
`;
function hash(x,y,z) {
    let h=Math.imul(x,1597334677)^Math.imul(y,3812015801)^Math.imul(z,2798796415);
    h=Math.imul(h^(h>>>16),2146121005);h=Math.imul(h^(h>>>15),2221713035);h^=h>>>16;
    return (h>>>8)/16777216;
}
const mix=(a,b,t)=>a+(b-a)*t;
function noise(p) {
    const i=p.map(Math.floor),f=p.map((v,j)=>v-i[j]).map(t=>t*t*(3-2*t));
    const h=(x,y,z)=>hash(i[0]+x,i[1]+y,i[2]+z);
    return mix(mix(mix(h(0,0,0),h(1,0,0),f[0]),mix(h(0,1,0),h(1,1,0),f[0]),f[1]),
        mix(mix(h(0,0,1),h(1,0,1),f[0]),mix(h(0,1,1),h(1,1,1),f[0]),f[1]),f[2]);
}
function smooth(a,b,x) {const t=Math.max(0,Math.min(1,(x-a)/(b-a)));return t*t*(3-2*t);}
export function sampleCloudDensity(direction,config) {
    if (!(config.clouds>0) || !(direction[1]>0)) return 0;
    const offset=config.cloudOffset || [0,0,0];
    const p=direction.map((v,i)=>v*config.cloudScale*8*(i===1?.45:1)+offset[i]);
    const n=noise(p)*.55+noise(p.map(v=>v*2.03+5))*.27
        +noise(p.map(v=>v*4.11+11))*.13+noise(p.map(v=>v*8.21))*.05;
    return smooth(.76-config.clouds*.52,.9-config.clouds*.52,n)*smooth(0,.1,direction[1]);
}
