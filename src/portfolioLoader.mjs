import fs from 'node:fs';
import path from 'node:path';

function ensureDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}

export async function loadPortfolioState(config) {
  // 1. Explicit local file override (handy for local testing or mounted volume)
  if (config.portfolioLocalPath) {
    const raw = fs.readFileSync(config.portfolioLocalPath, 'utf8');
    return { state: JSON.parse(raw), source: `local:${config.portfolioLocalPath}` };
  }

  // 2. Private GitHub Contents API auto-sync
  if (config.github.token && config.github.repo) {
    const url = `https://api.github.com/repos/${config.github.repo}/contents/${config.github.portfolioPath}?ref=${encodeURIComponent(config.github.branch)}`;
    try {
      const res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${config.github.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'market-monitor/1.0',
        },
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        throw new Error(`GitHub API HTTP ${res.status}: ${res.statusText}`);
      }
      const data = await res.json();
      const decoded = Buffer.from(data.content || '', 'base64').toString('utf8');
      const parsed = JSON.parse(decoded);
      ensureDir(config.portfolioCachePath);
      fs.writeFileSync(config.portfolioCachePath, decoded, 'utf8');
      return { state: parsed, source: `github:${config.github.repo}@${config.github.branch}` };
    } catch (err) {
      if (fs.existsSync(config.portfolioCachePath)) {
        const cached = fs.readFileSync(config.portfolioCachePath, 'utf8');
        console.warn(`[portfolio] GitHub sync failed (${err.message}); using cache.`);
        return { state: JSON.parse(cached), source: 'cache' };
      }
      throw err;
    }
  }

  // 3. Cache fallback if previously synced
  if (fs.existsSync(config.portfolioCachePath)) {
    const cached = fs.readFileSync(config.portfolioCachePath, 'utf8');
    return { state: JSON.parse(cached), source: 'cache' };
  }

  throw new Error('No portfolio source configured. Set GITHUB_TOKEN or PORTFOLIO_LOCAL_PATH in .env.');
}
