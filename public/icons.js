// Consistent 20px outline icons; W-Mail branding, Fluent-style visual weight.
const paths = {
  mail: ['M3 5h14v10H3z', 'm3 5 7 5 7-5'],
  menu: ['M3 5h14M3 10h14M3 15h14'],
  search: ['M14 14l4 4', 'M15 9a6 6 0 1 1-12 0 6 6 0 0 1 12 0'],
  compose: ['m12 4 4 4M4 13l-1 4 4-1L17 6l-3-3z'],
  inbox: ['M3 4h14v12H3z', 'M3 11h4l1 2h4l1-2h4'],
  star: ['m10 2 2.5 5 5.5.8-4 4 1 5.7-5-2.7-5 2.7 1-5.7-4-4 5.5-.8z'],
  unread: ['M3 5h14v11H3z', 'm3 5 7 5 7-5', 'M14 3h4v4'],
  send: ['m3 3 15 7-15 7 3-7z', 'M6 10h12'],
  archive: ['M3 4h14v3H3z', 'M4 7v10h12V7', 'M8 10h4'],
  trash: ['M4 5h12M7 5V3h6v2M5 5l1 12h8l1-12M8 8v6M12 8v6'],
  folder: ['M2 5h6l2 2h8v9H2z'],
  draft: ['M5 2h7l4 4v12H5z', 'M12 2v5h4M8 10h5M8 13h5'],
  refresh: ['M16 6a7 7 0 1 0 1 7', 'M16 2v5h-5'],
  back: ['m12 4-6 6 6 6'],
  close: ['m5 5 10 10M15 5 5 15'],
  attachment: ['m7 10 5-5a3 3 0 0 1 4 4l-7 7a4 4 0 0 1-6-6l7-7', 'm6 12 6-6'],
  reply: ['m8 4-5 5 5 5', 'M3 9h7a6 6 0 0 1 6 6'],
  replyAll: ['m7 4-4 5 4 5', 'm11 4-4 5 4 5', 'M7 9h5a5 5 0 0 1 5 5'],
  forward: ['m12 4 5 5-5 5', 'M17 9h-7a6 6 0 0 0-6 6'],
  chevron: ['m6 8 4 4 4-4'],
  plus: ['M10 3v14M3 10h14'],
  check: ['m4 10 4 4 8-9'],
  copy: ['M7 7h9v10H7z', 'M4 13V4h9'],
  shield: ['M10 2.5 16 5v5c0 3.7-2.6 6.2-6 7.5-3.4-1.3-6-3.8-6-7.5V5l6-2.5z', 'm7.5 10 1.8 1.8 3.5-3.6'],
  settings: ['M8 2h4l1 3 3 1 2 3-2 2v3l-3 1-1 3H8l-1-3-3-1v-3L2 9l2-3 3-1z', 'M13 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0'],
  bot: ['M4 6h12v10H4z', 'M10 3v3M8 3h4M7 10h1M12 10h1M7 13h6M2 9v4M18 9v4'],
  more: ['M4 10h.1M10 10h.1M16 10h.1'],
  code: ['m7 5-5 5 5 5M13 5l5 5-5 5M11 3 9 17'],
};

export function icon(name, filled = false) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 20 20',
    fill: filled ? 'currentColor' : 'none',
    stroke: 'currentColor',
    'stroke-width': '1.5',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  })) {
    svg.setAttribute(k, v);
  }
  for (const d of paths[name] || paths.mail) {
    const p = document.createElementNS(svg.namespaceURI, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}
