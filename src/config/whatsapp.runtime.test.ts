import {jest,describe,it,expect,afterEach} from "@jest/globals";
import {startWhatsAppWorker} from "./whatsapp.runtime.js";
describe("Ciclo del worker P5",()=>{
 afterEach(()=>{jest.useRealTimers();});
 it("no solapa iteraciones y detiene reintentos en shutdown",async()=>{
  jest.useFakeTimers();
  let finish!:(result:boolean)=>void;
  const runOnce=jest.fn<()=>Promise<boolean>>().mockImplementationOnce(()=>new Promise(r=>{finish=r})).mockResolvedValue(false);
  const stop=startWhatsAppWorker({runOnce},10);
  await jest.advanceTimersByTimeAsync(10);expect(runOnce).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(50);expect(runOnce).toHaveBeenCalledTimes(1);
  const stopped=stop();finish(true);await stopped;
  await jest.advanceTimersByTimeAsync(100);expect(runOnce).toHaveBeenCalledTimes(1);
 });
});
