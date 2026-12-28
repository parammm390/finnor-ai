const fs=require('node:fs');
const {fixture}=require('./fixtures.cjs');
const src=['plan','engine'].map(file=>fs.readFileSync('src/'+file+'.js','utf8')).join('\n');
module.exports={src,fixture,...new Function(src+';return {rehearsal,comparePlans,schedules};')()};
