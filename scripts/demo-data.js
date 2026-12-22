const examples = [
  ['Rehabilitation of district water supply mains and installation of pressure monitoring at service reservoirs', 'Water and sanitation', 'Pune', 'Maharashtra', 'Western District Works Office (demo)'],
  ['Annual maintenance of electrical equipment at municipal libraries', 'Facilities maintenance', 'Jaipur', 'Rajasthan', 'Aravali Civic Services (demo)'],
  ['Supply of laboratory equipment for district training centres', 'Equipment and supplies', 'Bengaluru', 'Karnataka', 'South District Training Board (demo)'],
  ['Renewal of rural road markings and safety signage across two maintenance zones', 'Roads and transport', 'Nashik', 'Maharashtra', 'Western District Works Office (demo)'],
  ['Accessibility audit and signage design for public service centres', 'Professional services', 'Jaipur', 'Rajasthan', 'Aravali Civic Services (demo)'],
  ['Supply and commissioning of drinking water testing equipment', 'Water and sanitation', 'Pune', 'Maharashtra', 'Western District Works Office (demo)'],
];

export function demoData(now = new Date()) {
  const day = (offset) => new Date(now.getTime() + offset * 86400_000).toISOString().slice(0, 10);
  const soonIso = (hours) => new Date(now.getTime() + hours * 3_600_000).toISOString();
  return examples.map(([title, category, city, state, authority], index) => {
    const closingDate = index === 4 ? null : index < 3 ? soonIso(12 * (index + 1)) : day(15 + index);
    return {
      title, slug: `demo-notice-${index + 1}`, category, city, state, authority,
      reference: `DEMO-2026-${index + 1}`, referenceKey: `demo2026${index + 1}`, source: 'Fictional training data',
      officialUrl: 'https://example.invalid/', demo: true, publication: 'published', visibility: 'public',
      type: index % 2 ? 'Open tender' : 'Request for proposal', status: index === 4 ? 'unknown' : 'open',
      publishedAt: new Date(now.getTime() - index * 3600_000), sourceCheckedAt: index === 4 ? null : now,
      noticeDate: day(-index), noticeDay: day(-index), closingDate,
      closingDay: closingDate ? closingDate.slice(0, 10) : null,
      summary: 'This fictional notice demonstrates how Golden Tender presents scope, location and dates. It does not represent a bid opportunity.',
    };
  });
}
