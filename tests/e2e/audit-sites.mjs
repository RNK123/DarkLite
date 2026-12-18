// Curated corpus of diverse real-world websites for automated DarkLite visual auditing.
// Covers: wikis, docs, Tailwind/CSS-vars, editorial/news, forums/Q&A, developer hubs,
// search/forms, Shadow DOM web components, dense specs, and native already-dark controls.
export const AUDIT_SITES = [
  // --- Wikis & Documentation (tables, infoboxes, code blocks, CSS vars, callouts) ---
  {
    id: 'wikipedia',
    name: 'Wikipedia',
    url: 'https://en.wikipedia.org/wiki/Dark_mode',
    category: 'wiki',
    expected: 'light',
  },
  {
    id: 'mdn',
    name: 'MDN Web Docs',
    url: 'https://developer.mozilla.org/en-US/docs/Web/CSS/color_value',
    category: 'docs',
    expected: 'light',
  },
  {
    id: 'python-docs',
    name: 'Python Docs',
    url: 'https://docs.python.org/3/library/asyncio.html',
    category: 'docs',
    expected: 'light',
  },
  {
    id: 'rust-book',
    name: 'The Rust Book',
    url: 'https://doc.rust-lang.org/book/ch01-01-installation.html',
    category: 'docs',
    expected: 'light',
  },
  {
    id: 'w3c-css',
    name: 'W3C CSS Color 4 Spec',
    url: 'https://www.w3.org/TR/css-color-4/',
    category: 'spec',
    expected: 'light',
  },

  // --- News & Editorial (hero photos, cards, typography, icons, badges) ---
  {
    id: 'bbc-news',
    name: 'BBC News',
    url: 'https://www.bbc.com/news',
    category: 'news',
    expected: 'light',
  },
  {
    id: 'lemonde',
    name: 'Le Monde',
    url: 'https://www.lemonde.fr/',
    category: 'news',
    expected: 'light',
  },
  {
    id: 'theguardian',
    name: 'The Guardian',
    url: 'https://www.theguardian.com/international',
    category: 'news',
    expected: 'light',
  },
  {
    id: 'npr-text',
    name: 'NPR Text',
    url: 'https://text.npr.org/',
    category: 'minimal',
    expected: 'light',
  },

  // --- Developer Platforms, Q&A & Forums (badges, tags, SVG icons, subtle grays) ---
  {
    id: 'hackernews',
    name: 'Hacker News',
    url: 'https://news.ycombinator.com/',
    category: 'forum',
    expected: 'light',
  },
  {
    id: 'github-explore',
    name: 'GitHub Explore (Light)',
    url: 'https://github.com/explore',
    category: 'dev',
    expected: 'light',
  },
  {
    id: 'docs-github',
    name: 'GitHub Docs',
    url: 'https://docs.github.com/en',
    category: 'docs',
    expected: 'light',
  },
  {
    id: 'dev-to',
    name: 'DEV Community',
    url: 'https://dev.to/',
    category: 'forum',
    expected: 'light',
  },
  {
    id: 'pypi',
    name: 'PyPI',
    url: 'https://pypi.org/',
    category: 'dev',
    expected: 'light',
  },
  {
    id: 'pkg-go',
    name: 'pkg.go.dev',
    url: 'https://pkg.go.dev/net/http',
    category: 'docs',
    expected: 'light',
  },

  // --- Search, Forms & Classic Web ---
  {
    id: 'ddg-html',
    name: 'DuckDuckGo HTML',
    url: 'https://html.duckduckgo.com/html/?q=css+dark+mode',
    category: 'search',
    expected: 'light',
  },
  {
    id: 'archlinux',
    name: 'Arch Linux',
    url: 'https://archlinux.org/',
    category: 'classic',
    expected: 'light',
  },
  {
    id: 'docs-stripe',
    name: 'Stripe Docs',
    url: 'https://docs.stripe.com/',
    category: 'docs',
    expected: 'light',
  },
  {
    id: 'craigslist',
    name: 'Craigslist',
    url: 'https://paris.craigslist.org/',
    category: 'classifieds',
    expected: 'light',
  },

  // --- Modern SPA / Tailwind v4 / Radix / Charts / SaaS UI (modern bug traps) ---
  {
    id: 'shadcn-ui',
    name: 'shadcn/ui DropdownMenu',
    url: 'https://ui.shadcn.com/docs/components/dropdown-menu',
    category: 'modern-ui',
    tier: 'modern',
    expected: 'light',
  },
  {
    id: 'radix-tabs',
    name: 'Radix Primitives Tabs',
    url: 'https://www.radix-ui.com/primitives/docs/components/tabs',
    category: 'modern-ui',
    tier: 'modern',
    expected: 'light',
  },
  {
    id: 'tailwind-colors',
    name: 'Tailwind CSS Colors',
    url: 'https://tailwindcss.com/docs/colors',
    category: 'modern-ui',
    tier: 'modern',
    expected: 'light',
  },
  {
    id: 'artificialanalysis',
    name: 'Artificial Analysis',
    url: 'https://artificialanalysis.ai/',
    category: 'modern-spa',
    tier: 'modern',
    expected: 'light',
  },
  {
    id: 'recharts',
    name: 'Recharts SVG Charts',
    url: 'https://recharts.org/en-US/',
    category: 'modern-charts',
    tier: 'modern',
    expected: 'light',
  },
  {
    id: 'stripe-pricing',
    name: 'Stripe Pricing',
    url: 'https://stripe.com/pricing',
    category: 'modern-saas',
    tier: 'modern',
    expected: 'light',
  },
  {
    id: 'vercel-docs',
    name: 'Vercel Docs',
    url: 'https://vercel.com/docs',
    category: 'modern-docs',
    tier: 'modern',
    expected: 'light',
  },

  // --- Native Already-Dark Control Sites (must stay untouched!) ---
  {
    id: 'linear',
    name: 'Linear (Native Dark)',
    url: 'https://linear.app/',
    category: 'native-dark',
    expected: 'dark',
  },
];
