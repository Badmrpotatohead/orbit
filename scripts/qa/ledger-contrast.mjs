// Static token arithmetic for the measured Ledger text failures. This is not
// computed browser contrast: gradients, actual ancestors and font rendering
// still need the separately authorized Sweep accessibility lane.
import {readFileSync} from 'node:fs';
import postcss from 'postcss';

const theme=postcss.parse(readFileSync(new URL('../../src/theme-tokens.css',import.meta.url),'utf8'));
const ledger=postcss.parse(readFileSync(new URL('../../src/modules/ledger-mode.css',import.meta.url),'utf8'));
const blend=(a,b,weight)=>a.map((v,i)=>v*weight+b[i]*(1-weight));
const lum=c=>c.map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((n,v,i)=>n+v*[.2126,.7152,.0722][i],0);
const contrast=(a,b)=>(Math.max(lum(a),lum(b))+.05)/(Math.min(lum(a),lum(b))+.05);

export function ledgerContrastMeasurements() {
  const results=[];
  for(const dark of [false,true]) {
    const vars={};
    const add=(tree,selector)=>tree.walkRules(rule=>{if(rule.selector===selector)rule.walkDecls(d=>{if(d.prop.startsWith('--'))vars[d.prop]=d.value;});});
    add(theme,':root');if(dark)add(theme,':root.dark');
    add(ledger,'.lg');if(dark)add(ledger,':root.dark .lg');
    const resolve=value=>{
      const s=value.trim(),variable=/^var\((--[\w-]+)\)$/.exec(s);
      if(variable){if(!vars[variable[1]])throw new Error('Missing '+variable[1]);return resolve(vars[variable[1]]);}
      if(/^#[\da-f]{6}$/i.test(s))return [1,3,5].map(i=>parseInt(s.slice(i,i+2),16));
      const rgba=/^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/.exec(s);
      if(rgba)return rgba.slice(1).map(Number);
      const mix=/^color-mix\(in srgb,\s*(var\(--[\w-]+\))\s+([\d.]+)%,\s*(var\(--[\w-]+\))\)$/.exec(s);
      if(mix)return blend(resolve(mix[1]),resolve(mix[3]),Number(mix[2])/100);
      throw new Error('Unsupported static color '+s);
    };
    const color=(token,under)=>{const c=resolve(`var(${token})`);return c.length===4?blend(c.slice(0,3),under,c[3]):c;};
    const check=(label,foreground,background,under='--lg-surface')=>{
      const bg=color(background,color(under));
      results.push({theme:dark?'dark':'light',label,foreground,background,ratio:Number(contrast(color(foreground,bg),bg).toFixed(3))});
    };
    for(const background of ['--lg-bg','--lg-surface','--lg-surfaceHi','--lg-surfaceLo']) {
      check('Annotations, unavailable, reconciliation','--lg-dim',background);
      check('Muted annotations','--lg-muted',background);
      check('Positive financial figure','--lg-greenInk',background);
    }
    check('Importing daily / adds up','--lg-greenInk','--lg-greenDim');
    check('Unavailable status','--lg-yellowText','--lg-yellowDim');
    check('Failed status','--lg-red','--lg-redDim');
    check('Active status','--lg-amber','--lg-amberDim');
    check('Primary action','--lg-onAmber','--lg-amber');
  }
  return results;
}
