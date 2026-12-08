import fs from 'node:fs';
import vm from 'node:vm';
const html=fs.readFileSync(new URL('../../src/index.html',import.meta.url),'utf8');
// Load production currency helpers, rather than stubbing currencies in renderer tests.
export function installCurrencyUI(context) {
  let source=html.slice(html.indexOf('const CURRENCIES ='),html.indexOf('const num ='));
  // Older renderer harnesses deliberately use a fixed money stub; keep that dependency.
  if(context.money)source=source.replace(/^const money = .*\n/m,'');
  vm.runInContext(source,context);
  vm.runInContext(html.slice(html.indexOf('function currencyUpper('),html.indexOf('function rmbUpper(')),context);
  return context;
}
