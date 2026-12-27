const fs=require('node:fs');
const {src,fixture}=require('./load.cjs');
const read=f=>fs.readFileSync('src/'+f,'utf8');
const values={css:read('style.css').replace('{{font}}',fs.readFileSync('../../../../public/fonts/Inter-4.1.woff2').toString('base64')),
  ui:read('ui.js'),engine:src,fixture:JSON.stringify(fixture).replaceAll('<','\\u003c'),license:fs.readFileSync('../../../../public/fonts/Inter-OFL.txt','utf8')};
const html=read('page.html').replace(/\{\{(\w+)\}\}/g,(_,key)=>values[key]);
new Function(html.split('<script>')[1].split('</script>')[0]);
fs.writeFileSync('08-workspace.html',html);
console.log('Built offline HTML with embedded Inter OFL and verified case',fixture.caseHash);
