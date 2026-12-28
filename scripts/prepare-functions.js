const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const fnDir = path.join(root, 'functions');

for (const dir of ['dist', 'data', 'public']) {
  const src = path.join(root, dir);
  const dst = path.join(fnDir, dir);
  fs.rmSync(dst, { recursive: true, force: true });
  fs.cpSync(src, dst, { recursive: true });
}

console.log('Prepared functions/ bundle with dist/, data/, and public/.');
