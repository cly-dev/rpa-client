import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { transformWithEsbuild } from 'vite'
import { describe, expect, it } from 'vitest'

const enabled = process.env.RPA_BROWSER_INTEGRATION === '1' || import.meta.env.MODE === 'parallel-test'
describe.skipIf(!enabled)('native vision image processing', () => {
  it('resizes real PNG and JPEG images in Electron and preserves small images, order and roles', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'rpa-vision-native-'))
    try {
      const source = await readFile('src/runner/vision-image-preparation.ts', 'utf8')
      const transformed = await transformWithEsbuild(source, 'vision-image-preparation.ts', { loader: 'ts', format: 'cjs', target: 'node22', sourcemap: false })
      const script = join(directory, 'check.cjs')
      await writeFile(script, `${transformed.code}
const {app,nativeImage}=require('electron');const assert=require('node:assert/strict');app.dock?.hide();
app.whenReady().then(async()=>{
 const large=nativeImage.createFromBitmap(Buffer.alloc(3000*2000*4,255),{width:3000,height:2000});
 const png='data:image/png;base64,'+large.toPNG().toString('base64');const jpeg='data:image/jpeg;base64,'+large.toJPEG(92).toString('base64');
 const images=[{dataUrl:png,label:'reference',role:'reference'},{dataUrl:jpeg,label:'input',role:'input'}];
 const result=await module.exports.prepareVisionImages(images,{patchBudget:1000,maxEdge:2048});
 assert.deepEqual(result.images.map(i=>[i.label,i.role]),[['reference','reference'],['input','input']]);
 for(const image of result.images){const decoded=nativeImage.createFromDataURL(image.dataUrl);assert.equal(decoded.isEmpty(),false);const size=decoded.getSize();assert(module.exports.imagePatchCount(size.width,size.height)<=1000);assert(Math.abs(size.width/size.height-1.5)<0.01);}
 assert(result.images[0].dataUrl.startsWith('data:image/png;'));assert(result.images[1].dataUrl.startsWith('data:image/jpeg;'));assert.equal(images[0].dataUrl,png);
 const small=nativeImage.createFromBitmap(Buffer.alloc(64*64*4,255),{width:64,height:64});const dataUrl=small.toDataURL();
 const unchanged=await module.exports.prepareVisionImages([{dataUrl,label:'small',role:'input'}]);assert.equal(unchanged.images[0].dataUrl,dataUrl);
 const retry=await module.exports.prepareVisionImages(result.images,{patchBudget:300,forceScale:0.5});assert.notEqual(retry.images[0].dataUrl,result.images[0].dataUrl);
 console.log('VISION_NATIVE_QA_OK');app.exit(0);
}).catch(error=>{console.error(error);app.exit(1)});
`)
      const binary = createRequire(import.meta.url)('electron') as string
      const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
      const result = await promisify(execFile)(binary, [script], { timeout: 20000, env })
      expect(result.stdout).toContain('VISION_NATIVE_QA_OK')
    } finally { await rm(directory, { recursive: true, force: true }) }
  }, 30000)
})
