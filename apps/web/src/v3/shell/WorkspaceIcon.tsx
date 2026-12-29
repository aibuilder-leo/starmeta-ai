const shapes = {
  trash:'M3 6h18M9 6V3h6v3M5 6l1 14a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1l1-14M10 10v7m4-7v7',
  goal: 'M20 12a8 8 0 1 1-8-8m4 8a4 4 0 1 1-4-4m0 4 6-6m-1 1V4l3-2v3h3l-2 2Z',
  compass: 'M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 0 1 19 0ZM16 8l-2.5 5.5L8 16l2.5-5.5L16 8Z',
  inbox: 'M2 13l4-9h12l4 9v6q0 1-2 1H4q-2 0-2-1ZM2 13h6l2 3h4l2-3h6',
  shield: 'M12 2q4 3 8 3v6q0 7-8 11-8-4-8-11V5q4 0 8-3ZM12 8v4m0 3v.3',
  people: 'M9 4a3.5 3.5 0 1 1-.01 0M2 20v-2c0-5 14-5 14 0v2M16 4c4 0 4 7 0 7m2 4q4 0 4 5',
  menu: 'M3 5h18M3 12h18M3 19h18',
  plus: 'M5 12h14M12 5v14',
  search: 'M20.5 20.5 16 16M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0Z',
  write: 'M13 5H6a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-7M17 4l3 3M10 14l.5-3.5L18 3a2.1 2.1 0 1 1 3 3l-7.5 7.5Z',
  close:'m6 6 12 12M6 18 18 6',
  moon: 'M21 13a9 9 0 1 1-10-10 7 7 0 0 0 10 10Z',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5',
  terminal:'m5 7 5 5-5 5m7 0h7',
  history: 'M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v5l3 2',
  folder: 'M3 7V5a1 1 0 0 1 1-1h5l2 3h9a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18',
  chat: 'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 3V6a2 2 0 0 1 2-2Z',
  hash: 'M5 8h16M3 16h16M11 3 7 21M17 3l-4 18',
  task: 'M19.8 10a8 8 0 1 1-4.2-5.2M9 11l3 3 9-10',
  note: 'M5 3h10l4 4v14H5ZM14 3v5h5M9 12h6m-6 4h4',
  analyze: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-2 5 6 6M7 10h6m-6 3h3',
  review: 'M6 8v8m0-8a2.5 2.5 0 1 1 0-5 2.5 2.5 0 1 1 0 5Zm0 13a2.5 2.5 0 1 1 0-5 2.5 2.5 0 1 1 0 5Zm12 0a2.5 2.5 0 1 1 0-5 2.5 2.5 0 1 1 0 5Zm0-5v-6a5 5 0 0 0-5-5h-1m3-3-3 3 3 3',
  panel: 'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm5 0v16',
  chevron: 'm6 9 6 6 6-6',
  activity: 'M2 12h5l3-8 4 16 3-8h5',
  tools: 'M4 6h9M4 12h6M4 18h8M17 8c.6 3.6 1.5 4.5 5 5-3.5.5-4.4 1.4-5 5-.6-3.6-1.5-4.5-5-5 3.5-.5 4.4-1.4 5-5Z',
  send: 'M12 20V4m-7 7 7-7 7 7',
};
export function WorkspaceIcon({name, size = 17}: {name:keyof typeof shapes; size?:number}) {
  return <svg width={size} height={size} viewBox="0 0 24 24" strokeWidth="1.65" stroke="currentColor"
    fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={shapes[name]}/></svg>;
}
