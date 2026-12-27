'use strict';
// Optional local fallback for browsers that do not open HTML files from disk.
// Only this one static document is served. No directory listing, API, logging or writes.
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const html=fs.readFileSync(path.join(__dirname,'../08-workspace.html'));
const origin='http://127.0.0.1:3456';
const server=http.createServer((req,res)=>{
  res.setHeader('Cache-Control','private, no-store');
  if(req.method!=='GET'||req.headers.host!=='127.0.0.1:3456'||!['/','/08-workspace.html'].includes(req.url)){
    res.writeHead(404);return res.end();
  }
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','X-Content-Type-Options':'nosniff'});
  res.end(html);
});
if(require.main===module)server.listen(3456,'127.0.0.1',()=>console.log(origin+'/08-workspace.html · Press Ctrl+C to stop'));
module.exports={server,origin};
