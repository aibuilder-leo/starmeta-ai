import { collectSources, explorationFeeds, type Source } from '../src/exploration/feeds';

// Run on a host allowed to fetch public material. No project data or employee runtime is needed.
const feeds = explorationFeeds(process.env.STARMATE_EXPLORATION_FEEDS);
if (!feeds.size) throw Error('请先配置 STARMATE_EXPLORATION_FEEDS');
const entries = new Map<string, Source[]>();
for (const [projectId, sources] of feeds) {
  entries.set(projectId, await collectSources(sources, new AbortController().signal));
}
process.stdout.write(JSON.stringify(Object.fromEntries(entries)) + '\n');
