import { DiscoverySignal } from '@starmeta-ai/contracts/rd';
import { cleanText } from '../exploration/feeds';
import type { Inventory, ProjectReader, Selection } from '../exploration/project';

export type Evidence = Omit<DiscoverySignal,'id'|'projectId'>;
export type DiscoveryProject = {
  id:string; name:string; records:Evidence[];
  reader?: ProjectReader;
};
type Repository = { projectId:string; prefix:string; reader:ProjectReader; inventory:Inventory };

// Source IDs are minted here. Neither a model nor a repository can supply a clickable address for internal evidence.
export function scrub(raw:string,limit:number) {
  return cleanText(raw,Math.max(1000,limit))
    .replace(/\b(?:glx_|sk-|gh[pousr]_)[\w-]{10,}|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,'[已隐藏]')
    .replace(/(?:https?|ssh|file):\/\/\S+/gi,'[链接]').slice(0,limit).trim();
}

export async function prepareMaterials(projects:DiscoveryProject[],signal:AbortSignal) {
  const sources:DiscoverySignal[]=[], gaps:string[]=[], repositories:Repository[]=[];
  const covered:{id:string;name:string;base?:string}[]=[];
  function add(projectId:string|null,s:Evidence) {
    const title=scrub(s.title,140), detail=scrub(s.detail,500), ref=scrub(s.ref,180);
    if(!title || !detail || !ref)return;
    const row=DiscoverySignal.parse({ ...s,id:'S'+(sources.length+1),projectId,title,detail,ref });
    sources.push(row);
  }
  for (const p of projects) {
    signal.throwIfAborted();
    const name=scrub(p.name,240) || '项目';
    const project:{id:string;name:string;base?:string}={id:p.id,name};
    covered.push(project);
    for(const record of p.records)add(p.id,record);
    if(!p.reader){
      gaps.push(name+' · 没有可读取的授权仓库，未核验源码。');
      continue;
    }
    try {
      const base=await p.reader.baseline();
      const inventory=await p.reader.inventory(base,'');
      project.base=base;
      repositories.push({projectId:p.id,prefix:'P'+covered.length+':',reader:p.reader,inventory});
      for(const c of inventory.history.slice(0,12)) {
        add(p.id,{kind:'commit',title:'项目迭代 · '+c.sha.slice(0,9),detail:c.subject,ref:c.sha,at:new Date(c.date).toISOString()});
      }
      const doc=await p.reader.introduction(inventory.files);
      if(doc)add(p.id,{kind:'docs',title:'项目说明',detail:doc,ref:'README.md @ '+base.slice(0,12)});
    } catch {
      signal.throwIfAborted();
      gaps.push(name+' · 未能完整读取当前仓库，不能推断功能缺失。');
    }
  }
  const files=repositories.flatMap(r=>r.inventory.files.map(f=>({id:r.prefix+f.id,path:scrub(f.path,300),projectId:r.projectId})));
  async function inspect(selection:Selection[]) {
    for(const repo of repositories){
      signal.throwIfAborted();
      const chosen=selection.filter(x=>x.file.startsWith(repo.prefix)).map(x=>({...x,file:x.file.slice(repo.prefix.length)}));
      if(!chosen.length)continue;
      try {
        const chunks=await repo.reader.inspect(repo.inventory.files,chosen);
        for(const file of chunks){
          const terms=chosen.find(x=>x.file===file.id)!.terms;
          const lines=file.lines;
          const matched=lines.filter(l=>terms.some(t=>l.text.toLowerCase().includes(t.toLowerCase())));
          // Preserve line numbers and both sides of a condition, including adjacent guard clauses.
          const picked=new Set<number>();
          for (const pivot of [...matched,...lines]) {
            if(picked.size>=2 || [...picked].some(n=>Math.abs(n-pivot.number)<10))continue;
            picked.add(pivot.number);
            const context=lines.filter(l=>l.number>=pivot.number-2 && l.number<=pivot.number+3);
            const detail=context.map(l=>l.number+' '+l.text.slice(0,105)).join('  ');
            add(repo.projectId,{kind:'code',title:file.path.slice(-140),detail,ref:file.path.slice(-135)+':'+pivot.number+' @ '+repo.inventory.history[0]!.sha.slice(0,12)});
          }
        }
      } catch {
        signal.throwIfAborted();
        gaps.push(repo.prefix+'部分代码上下文无法读取。');
      }
    }
  }
  return { sources,projects:covered,files,gaps,add,inspect };
}
export type Materials = Awaited<ReturnType<typeof prepareMaterials>>;
