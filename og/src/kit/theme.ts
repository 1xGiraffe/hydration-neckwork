// The explorer's light theme (explorer-ui/src/styles/global.css, :root[data-theme="light"])
// in the names the cards use. A preview cannot follow its reader's theme, so every card
// is light, like the static og-image.png.
export const T = {
  bg: '#EFEDEA', card: '#ffffff', soft: '#f6f4f1',
  high: '#232226', mid: '#5f5b67', low: '#686571', lowest: '#bdb8c6',
  line: 'rgba(36,14,50,0.13)', hair: 'rgba(36,14,50,0.08)',
  accent: '#e53e76', accentText: '#b8255a',
  green: '#45AC1F', greenText: '#2b7311', red: '#d83b3b', redText: '#b42a2a',
  sky: '#1d66b8', amber: '#b58800', amberText: '#856100', lavender: '#8a3cb3', neutral: '#7B8298',
  trade: '#A04508', borrow: '#7A5D00', liquidity: '#1F60A4',
  xcm: '#3F5570', stake: '#6B3FAE', bond: '#17877D', juicer: '#6B8A12', bil: '#1F7F33', intent: '#7F66E6', vote: '#98387F',
} as const

/** Font family names, as registered in fonts.ts. Titles are Gazpacho, copy Geist, every number and address Geist Mono. */
export const F = { title: 'Gazpacho', titleLight: 'GazpachoRegular', body: 'Geist', bodyMedium: 'GeistMedium', mono: 'GeistMono', monoBold: 'GeistMonoSemiBold', emoji: 'Emoji' } as const
export type Font = keyof typeof F
export const W = 1200, H = 630, PAD = 56
