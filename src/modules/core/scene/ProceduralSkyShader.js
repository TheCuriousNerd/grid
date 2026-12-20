// Copyright © 2025–2026 Alexander Strupinski (TheCuriousNerd) and the Grid Zero contributors.
import { SKY_HORIZON_GLSL } from '../components/builtins/skyHorizon.js';
import { CLOUD_GLSL } from '../components/builtins/skyClouds.js';
import { SKY_PALETTE_GLSL } from '../components/builtins/skyPalette.js';
export const PROCEDURAL_SKY_GLSL = `
            precision highp float;
            ${CLOUD_GLSL}
            ${SKY_HORIZON_GLSL}
            ${SKY_PALETTE_GLSL}

            uniform vec3 cloudOffset;
            uniform float nightFill,cloudThickness,cloudBacklight,moonCloudLight;
            uniform vec3 sun, sunColor, moonDirection, moonRight, moonUp;
            uniform float moonSize,moonEnabled,eclipsesEnabled,solarCoverage;
            uniform float haze,brightness,clouds,cloudScale,sunSize,sunEnabled;
            float hash(vec3 p){return fract(sin(dot(p,vec3(127.1,311.7,74.7)))*43758.5453);}
            float noise(vec3 p){vec3 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
                return mix(mix(mix(hash(i),hash(i+vec3(1,0,0)),f.x),
                    mix(hash(i+vec3(0,1,0)),hash(i+vec3(1,1,0)),f.x),f.y),
                    mix(mix(hash(i+vec3(0,0,1)),hash(i+vec3(1,0,1)),f.x),
                    mix(hash(i+vec3(0,1,1)),hash(i+vec3(1,1,1)),f.x),f.y),f.z);}
            float fbm(vec3 p){return noise(p)*.55+noise(p*2.03+5.)*.27+noise(p*4.11+11.)*.13+noise(p*8.21)*.05;}
            float lunarRelief(vec2 p){
                vec2 cell=floor(p), f=fract(p);float h=0.;
                for(int j=-1;j<=1;j++) for(int i=-1;i<=1;i++){
                    vec2 g=vec2(float(i),float(j)), id=cell+g;
                    vec2 center=vec2(hash(vec3(id,3.)),hash(vec3(id,7.)))*.7+.15;
                    float radius=.12+hash(vec3(id,11.))*.25;
                    float q=length(g+center-f)/radius;
                    h+=.12*exp(-pow((q-1.)/.16,2.))-.09*(1.-smoothstep(.65,.95,q));
                }
                return h;
            }
            vec3 lunarSurface(vec2 uv,vec3 n,vec3 right,vec3 up,float footprint){
                float h=lunarRelief(uv*15.);

                float detail=1.-smoothstep(.009,.035,footprint);
                float eps=.002;
                vec2 slope=vec2(lunarRelief((uv+vec2(eps,0))*15.)-h,
                    lunarRelief((uv+vec2(0,eps))*15.)-h);
                // Normalize both finite differences by the sample spacing.
                slope /= eps;
                vec3 perturbed=normalize(n-(right*slope.x+up*slope.y)*.015*detail);
                float incidence=max(dot(perturbed,sun),0.);
                // Lunar diffuse response keeps the full moon from looking like a smooth ball.
                float diffuse=incidence/(.35+.65*max(0.,-dot(n,moonDirection)));
                float sea=smoothstep(.37,.59,fbm(vec3(uv*3.2,4.)));
                float mottling=fbm(vec3(uv*35.,9.));
                vec3 albedo=mix(vec3(.21,.23,.26),vec3(.55,.54,.51),sea);
                albedo*=.88+mottling*.24+h*detail;
                return albedo*(.006+diffuse*.9);
            }
            vec3 gridProceduralSky(vec3 d){
                float skyY=skyFullSphere>.5 ? abs(d.y) : d.y;
                vec3 skyDirection=vec3(d.x,skyY,d.z);
                float horizonVisibility=skyFullSphere>.5 ? 1. : gridHorizonVisibility(d.y);
                float day=smoothstep(-.12,.18,sun.y);
                float twilight=exp(-pow((sun.y+.025)/.16,2.));
                float horizon=exp(-max(skyY,0.)*mix(7.,3.,haze));
                float alignment=clamp(dot(d,sun),-1.,1.);
                float toward=pow(max(dot(normalize(d.xz+vec2(.00001)),normalize(sun.xz+vec2(.00001))),0.),3.);
                vec3 zenith=mix(vec3(.0006,.0013,.004),vec3(.045,.19,.52),day);
                vec3 edge=mix(vec3(.006,.009,.024),vec3(.48,.65,.86),day);
                // Broad warm horizon facing the sun, violet opposite it, blue overhead.
                edge=mix(edge,vec3(.62,.13,.035),twilight*(.32+.68*toward));
                vec3 color=mix(zenith,edge,horizon);
                color+=vec3(.09,.025,.075)*twilight*exp(-pow((skyY-.18)/.16,2.))*(1.-toward);
                color+=vec3(.42,.09,.012)*twilight*toward*exp(-max(skyY,0.)*9.);
                color=gridSkyGradient(color,skyY);
                color=mix(color,vec3(.022,.026,.032)*day+.0005,1.-horizonVisibility);
                float eclipseAmbient=mix(1.,.025,pow(solarCoverage,3.));
                color*=eclipseAmbient;
                color+=vec3(.65,.78,1.)*nightFill;
                float cloud=0.;
                if(clouds>0. && skyY>0.){
                    // Compress vertical cloud structure into broad horizontal banks.
                    vec3 p=skyDirection*cloudScale*8.;p.y*=2.;p+=cloudOffset;
                    float tau=gridCloudOpticalDepth(p,skyDirection,clouds,cloudThickness);
                    cloud=1.-exp(-tau);
                    // Short volume integration plus light-facing density probes:
                    // dark interiors, illuminated faces, and forward-scattered edges.
                    float sunDepth=gridCloudDensityAt(p+sun*.6,clouds)*cloudThickness;
                    float moonDepth=gridCloudDensityAt(p+moonDirection*.6,clouds)*cloudThickness;
                    float sunScatter=exp(-sunDepth*.8)*(.28+2.8*pow(max(alignment,0.),24.));
                    float moonScatter=exp(-moonDepth*.8)*(.28+2.8*pow(max(dot(d,moonDirection),0.),24.));
                    float edgeTransmission=exp(-tau*.16);
                    vec3 warm=mix(vec3(1.,.86,.7),vec3(1.,.22,.045),twilight);
                    float sunAbove=smoothstep(-.12,.12,sun.y)*sunEnabled*(1.-solarCoverage);
                    vec3 cloudAmbient=vec3(.055,.075,.11), cloudNight=vec3(.65,.78,1.), moonTint=vec3(.62,.75,1.);
                    if(skyCloudColorsEnabled>.5){
                        cloudAmbient=skyCloudShadowColor;cloudNight=skyCloudShadowColor;
                        warm=skyCloudLitColor;moonTint=skyCloudLitColor;
                    }
                    vec3 cloudLight=cloudAmbient*day*eclipseAmbient+cloudNight*nightFill;
                    cloudLight+=warm*sunColor*sunAbove*sunScatter*edgeTransmission*cloudBacklight;
                    cloudLight+=moonTint*moonCloudLight*moonScatter*edgeTransmission*cloudBacklight;
                    color=mix(color,cloudLight,cloud);
                }
                // Small angular disc with limb darkening, warm extinction at low altitude,
                // and separate soft aureole. Edge width tracks panorama pixel footprint.
                float angle=acos(alignment),radius=radians(sunSize*.5);
                float aa=max(fwidth(angle)*.65,.00035);
                float disc=1.-smoothstep(radius-aa,radius+aa,angle);
                float limb=sqrt(max(0.,1.-pow(angle/max(radius,.0001),2.)));
                float low=1.-smoothstep(0.,.35,sun.y);
                vec3 transmitted=exp(-vec3(.03,1.1,3.)*low*3.);
                float visibility=horizonVisibility*sunEnabled*(1.-cloud);
                float halo=exp(-angle/max(.012,.018+haze*.045));
                vec3 atmosphere=color;
                float moonAngle=acos(clamp(dot(d,moonDirection),-1.,1.));
                float moonRadius=radians(moonSize*.5);
                float moonAA=max(fwidth(moonAngle)*.6,.000001);
                float moonCover=(1.-smoothstep(moonRadius-moonAA,moonRadius+moonAA,moonAngle))*moonEnabled;
                float occultation=moonCover*eclipsesEnabled;
                color+=sunColor*transmitted*visibility*(1.-occultation)*(disc*mix(5.+limb*7.,1.2+limb*1.8,low)+halo*(.22+haze*.3));
                // Corona is strongest close to totality; the occulting disc stays opaque.
                color+=vec3(.45,.52,.65)*pow(solarCoverage,12.)*exp(-max(0.,angle-radius)*50.)
                    *(1.-moonCover)*horizonVisibility*(1.-cloud);
                // Surface normals point toward the viewer at disc center. The dot
                // product with the actual sun vector gives the correct illuminated side.
                float night=1.-smoothstep(-.18,-.035,sun.y);
                float mr=moonRadius;
                vec2 mp=vec2(dot(d,moonRight),dot(d,moonUp))/sin(mr);
                float rr=dot(mp,mp);
                float footprint=max(length(dFdx(mp)),length(dFdy(mp)));
                float lunarMask=moonCover*horizonVisibility*(1.-cloud)*(1.-(1.-eclipsesEnabled)*disc);
                if(lunarMask>0. && dot(d,moonDirection)>0.){
                    vec3 moonNormal=normalize(moonRight*mp.x+moonUp*mp.y-moonDirection*sqrt(max(0.,1.-rr)));
                    vec3 lunar=lunarSurface(mp,moonNormal,moonRight,moonUp,footprint);
                    float shadowAngle=acos(clamp(dot(d,-sun),-1.,1.));
                    // Approximate Earth's angular umbra and penumbra at lunar distance.
                    float umbra=(1.-smoothstep(radians(.62),radians(.72),shadowAngle))*eclipsesEnabled;
                    float penumbra=(1.-smoothstep(radians(.72),radians(1.02),shadowAngle))*eclipsesEnabled;
                    lunar*=mix(1.,.55,penumbra);
                    lunar=mix(lunar,lunar*vec3(.13,.025,.008)+vec3(.012,.0018,.0006),umbra);
                    // Daylight air remains in front of the lunar surface; the Moon
                    // obscures celestial objects behind it, not Earth's atmosphere.
                    color=mix(color,lunar+atmosphere,lunarMask);
                }
                vec3 cell=floor(d*550.);
                float stars=step(.9988,hash(cell))*pow(max(0.,1.-length(fract(d*550.)-.5)*2.),6.);
                color+=vec3(.65,.76,1.)*stars*night*(1.-cloud)*(1.-moonCover)*(skyFullSphere>.5 ? 1. : smoothstep(0.,.15,d.y));
                return max(gridSkyLowerOverlay(color,d.y),vec3(0.))*brightness;
            }`;
