import { memo, useId } from 'react';

// A dotted relief cut into the edge of the writing surface. Each row is one
// path, so the landscape scales with the composer without a canvas render loop.
export const Daybreak = memo(function Daybreak() {
  const id = useId();
  const fill = (key:string) => 'url(#'+id+key+')';
  return <svg className="daybreak" preserveAspectRatio="none" viewBox="0 0 480 170" fill="none" aria-hidden="true">
    <defs>
      <linearGradient id={id+'sun'} x2=".2" y2="1">
        <stop stopColor="#ff754c"/><stop offset=".6" stopColor="#ffad64"/><stop offset="1" stopColor="#ffdaab"/>
      </linearGradient>
      <linearGradient id={id+'back'}>
        <stop stopColor="#a295ff" stopOpacity="0"/><stop offset=".32" stopColor="#9874ff"/>
        <stop offset=".78" stopColor="#586cff"/><stop offset="1" stopColor="#609aff" stopOpacity="0"/>
      </linearGradient>
      <linearGradient id={id+'front'}>
        <stop stopColor="#7298ff" stopOpacity="0"/><stop offset=".38" stopColor="#6091ff"/>
        <stop offset=".66" stopColor="#344ff2"/><stop offset=".88" stopColor="#7985ff"/><stop offset="1" stopColor="#b29bff" stopOpacity=".1"/>
      </linearGradient>
      <pattern id={id+'sky'} width="7" height="7" patternUnits="userSpaceOnUse">
        <circle cx="3" cy="3" r=".8" fill="currentColor"/>
      </pattern>
      <radialGradient id={id+'fade'}>
        <stop stopColor="white"/><stop offset="1" stopColor="white" stopOpacity="0"/>
      </radialGradient>
      <mask id={id+'mask'}><ellipse cx="318" cy="114" rx="174" ry="123" fill={fill('fade')}/></mask>
    </defs>
    <rect width="480" height="170" mask={fill('mask')} fill={fill('sky')} opacity=".36"/>
    <circle className="rising" cx="300" cy="87" r="40" fill={fill('sun')}/>
    <g strokeLinecap="round">
      {Array.from({length:36},(_,i)=>
        <path key={i} d={'M24 '+(147+i*2)+' C140 149,160 '+(31+i*3)+' 262 '+(96+i*2.8)+' S373 '+(12+i*4)+' 480 '+(70+i*3.4)}
          stroke={fill('back')} strokeWidth={1.32+i*.019} strokeDasharray=".08 4" opacity=".78"/>)}
      <path d="M90 174C202 175 230 154 316 102S423 101 480 120V174Z" fill="var(--panel)"/>
      {Array.from({length:25},(_,i)=>
        <path key={i} d={'M20 '+(155+i*3)+' C188 '+(188-i*2.2)+' 237 '+(149+i*2.8)+' 316 '+(102+i*3.5)+' S428 '+(101+i*3)+' 486 '+(120+i*2)}
          stroke={fill('front')} strokeWidth={1.5+i*.024} strokeDasharray=".1 4.2"/>)}
    </g>
    <path stroke="currentColor" opacity=".7" strokeWidth="1.4" d="M213 39h10m-5-5v10m171-20h6m-3-3v6M128 83h6m-3-3v6"/>
    <circle cx="368" cy="53" r="2" fill="currentColor"/>
    <circle cx="188" cy="18" r="1.3" fill="currentColor"/>
  </svg>;
});

export function StarMark() {
  const id = useId();
  return <svg aria-hidden="true" width="32" height="32" viewBox="0 0 40 40" fill="none">
    <defs>
      <linearGradient id={id} x1=".15" y1=".1" x2=".85" y2=".9">
        <stop stopColor="#829cff"/><stop offset=".53" stopColor="currentColor"/><stop offset="1" stopColor="#5f42eb"/>
      </linearGradient>
    </defs>
    <circle cx="11.4" cy="10" r="6.2" fill="#ff854e"/>
    <path fill={'url(#'+id+')'} d="M2 25C7.5 22 12 21.2 17 16.5C22 11.8 23 6.3 24 2.4C30 3.8 35 8 37.2 13.2C27 13.6 22 23.8 14.5 28C10.8 30 7 30.4 5 30.1A18 18 0 0 1 2 25Z"/>
    <path fill="currentColor" d="M8.5 34.4C21.2 33.4 26.7 18.4 38.4 17.7A18.5 18.5 0 0 1 8.5 34.4Z"/>
  </svg>;
}
