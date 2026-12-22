// The shared Atlas renderer uses Material Symbols ligatures (route, bolt,
// star). The docs site doesn't otherwise load that font, so without this the
// icon names show up as words. icon_names subsets the font to just these
// three glyphs (Google requires them in alphabetical order); display=block
// keeps the words hidden while it loads.
export const ATLAS_ICON_FONT = {
  tag: 'link',
  attrs: {
    rel: 'stylesheet',
    href: 'https://fonts.googleapis.com/css2?family=Material+Symbols+Rounded:opsz,wght,FILL,GRAD@20..48,400..700,0..1,-50..200&icon_names=bolt,route,star&display=block',
  },
};
