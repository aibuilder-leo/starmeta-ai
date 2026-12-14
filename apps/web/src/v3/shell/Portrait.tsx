import { useId } from 'react';

// Keep the employee's assigned color, including in the compact member list.
export function Portrait({color, large, variant}:{color:string; large:boolean; variant:number}) {
  const key = useId();
  const shape=variant%4;
  const eye=shape===2 ? 4 : 3;
  const antenna=shape===1 || shape===3;
  return <span className={large?'av robot lg':'av robot'} style={{color}} aria-hidden="true">
    <svg viewBox="0 0 48 48" width="100%" height="100%" fill="none">
      <defs>
        <radialGradient id={key+'shell'} cx=".37" cy=".15" r=".9">
          <stop stopColor="white" stopOpacity=".8"/><stop offset=".57" stopColor="white" stopOpacity=".27"/>
          <stop offset=".87" stopColor="#18132c" stopOpacity=".03"/><stop offset="1" stopColor="#18132c" stopOpacity=".24"/>
        </radialGradient>
        <linearGradient id={key+'glass'} x2=".2" y2="1">
          <stop stopColor="#101021"/><stop offset="1" stopColor="#373749"/>
        </linearGradient>
      </defs>
      <g transform={shape%2 ? 'rotate(-6 24 24)' : 'rotate(5 24 24)'}>
        {antenna && <g stroke="currentColor" strokeWidth="2"><path d="M24 14V7"/><circle cx="24" cy="6" r="2" fill="currentColor"/></g>}
        {shape===0 && <path d="M10 20V7L21 14H27L38 7V20Z" fill="currentColor"/>}
        {shape===2 && <rect x="1" y="19" width="46" height="15" rx="5" fill="currentColor"/>}
        <rect x="5" y="11" width="38" height="31" rx={shape<2?12:15} fill="currentColor"/>
        <rect x="5" y="11" width="38" height="31" rx={shape<2?12:15} fill={'url(#'+key+'shell)'}/>
        <rect x="9" y="17" width="30" height="19" rx={shape===1?6:10} fill={'url(#'+key+'glass)'} stroke="white" strokeOpacity=".28"/>
        <path d="M14 21Q23 18 33 21" stroke="white" strokeOpacity=".17" strokeLinecap="round" strokeWidth="1.5"/>
        <path d={'M18.5 25v'+eye+'m11 0v-'+eye} stroke="#fff" strokeLinecap="round" strokeWidth="3.8"/>
      </g>
    </svg>
  </span>;
}
