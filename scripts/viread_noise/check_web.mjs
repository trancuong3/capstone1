// Playwright fulfills only files under the provisioned lab directory, offline.
// Input and output are synthetic/mixed speech in the ignored research cache.
import { chromium } from "../../frontend/node_modules/playwright/index.mjs";
import { readFile, writeFile, readdir } from "node:fs/promises";

const base = new URL("../../.cache/reading-research/lab-assets/noise/", import.meta.url);
const cache = new URL("../../.cache/reading-research/noise/ui-parity/", import.meta.url);
const cases = JSON.parse(await readFile(new URL("cases.json", cache), "utf8"));
const allowed = new Set((await readdir(base)).filter(name=>/\.(mjs|wasm|onnx)$/.test(name)));
const browser = await chromium.launch({ headless: true });
try {
  const ctx = await browser.newContext({offline:true,permissions:[],serviceWorkers:"block"});
  const origin="https://viread.invalid";
  let rejected=0,broken=false;
  await ctx.route("**/*", async (route)=>{
    const req=route.request(), url=new URL(req.url());
    const name=url.pathname.slice(1);
    if(req.method()!=="GET"||url.origin!==origin||(name&&!allowed.has(name))) {
      rejected++;
      return route.abort();
    }
    if(!name)return route.fulfill({body:"<!doctype html><title>Local test</title>",contentType:"text/html"});
    const data=await readFile(new URL(name,base));
    if(broken&&name==="gtcrn.wasm")data[20]^=1;
    return route.fulfill({body:data,contentType:name.endsWith(".mjs")?"text/javascript":name.endsWith("wasm")?"application/wasm":"application/octet-stream"});
  });
  const page=await ctx.newPage();
  page.on("pageerror",e=>console.error(e.message));
  page.on("console",msg=>{if(msg.type()==="error")console.error(msg.text().slice(0,260));});
  await page.goto(origin);
  async function run(engine,x){
    return page.evaluate(({engine,encoded})=>new Promise((resolve,reject)=>{
      const bytes=Uint8Array.from(atob(encoded),n=>n.charCodeAt(0));
      const samples=new Float32Array(bytes.buffer);
      const worker=new Worker("/audio-worker.mjs",{type:"module"});
      const t=setTimeout(()=>{worker.terminate();reject(Error("Timeout"));},60000);
      const encode=(arr)=>{
        const bytes=new Uint8Array(arr.buffer);
        let str="";
        for(let j=0;j<bytes.length;j+=16384)str+=String.fromCharCode(...bytes.subarray(j,j+16384));
        return btoa(str);
      };
      let progress=0;
      worker.onerror=()=>{clearTimeout(t);worker.terminate();reject(Error("Worker crashed"));};
      worker.onmessage=({data})=>{
        if(data.type==="progress"){progress++;return;}
        clearTimeout(t);worker.terminate();
        if(data.type==="result")resolve({...data,progress,mixed:encode(data.mixed),filtered:encode(data.filtered)});
        else if(data.type==="activity")resolve({...data,probabilities:Array.from(data.probabilities)});
        else resolve({type:data.type,progress});
      };
      worker.postMessage({engine,samples},[samples.buffer]);
    }),{engine,encoded:x.toString("base64")});
  }
  for (const {id,engines} of cases) {
    if(!/^[a-z0-9-]+$/.test(id))throw Error("Invalid fixture name");
    const input=await readFile(new URL(id+".f32",cache));
    for(const engine of engines){
      const result=await run(engine,input);
      if(engine==="silero"&&result.type==="activity"){
        await writeFile(new URL(id+"-silero.json",cache),JSON.stringify(result));
        continue;
      }
      if(result.type!=="result")throw Error(engine+" unavailable after "+result.progress+" progress messages");
      console.log(id,engine,"init",result.loadMs.toFixed(1),"filter",result.filterMs.toFixed(1),"ms");
      const {mixed,filtered,...info}=result;
      for(const [variant,waveform] of Object.entries({mixed,filtered})) {
        const buffer=Buffer.from(waveform,"base64");
        if(buffer.length!==input.length)throw Error("Length mismatch");
        await writeFile(new URL(id+"-"+engine+"-"+variant+".f32",cache),buffer);
      }
      await writeFile(new URL(id+"-"+engine+".json",cache),JSON.stringify(info));
    }
  }
  broken=true;
  const silent=Buffer.alloc(3200);
  const denied=await run("gtcrn",silent);
  const invalid=await run("wrong",silent);
  if(denied.type!=="unavailable"||invalid.type!=="unavailable"||rejected)throw Error("Asset guard failed");
  console.log("No external requests. Corrupt asset and unknown model refused.");
} finally {
  await browser.close();
}
