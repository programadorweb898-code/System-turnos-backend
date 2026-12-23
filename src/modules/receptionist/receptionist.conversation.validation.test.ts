import {isAffirmative,isCertain,simulationSchema,decisionSchema} from "./receptionist.conversation.validation.js";
describe("confirmación estricta del recepcionista",()=>{
 it.each(["confirmo","Sí, confirmo","CONFIRMAR.","si, confirmo"])("acepta %s",text=>expect(isAffirmative({kind:"text",text})).toBe(true));
 it.each(["sí","sí pero a las 18","confirmo cancelar todo","no confirmo","confirmo y cambiá profesional"])("no acepta %s",text=>expect(isAffirmative({kind:"text",text})).toBe(false));
 it("audio necesita confianza suficiente",()=>{
  expect(isCertain({kind:"audio_transcript",text:"confirmo"})).toBe(false);
  expect(isAffirmative({kind:"audio_transcript",text:"confirmo",confidence:.84})).toBe(false);
  expect(isAffirmative({kind:"audio_transcript",text:"confirmo",confidence:.85})).toBe(true);
 });
 it("rechaza claves desconocidas y modelos que ejecutan directamente",()=>{
  const valid={customerRef:"cliente-A",phone:"+5491100000000",messageId:"b86b8aa4-9130-4bad-8755-686d92121da8",input:{kind:"text",text:"hola"}};
  expect(simulationSchema.safeParse(valid).success).toBe(true);
  expect(simulationSchema.safeParse({...valid,tenantId:"otro"}).success).toBe(false);
  expect(simulationSchema.safeParse({...valid,input:{kind:"text",text:"hola",confidence:.9}}).success).toBe(false);
  expect(decisionSchema.safeParse({kind:"execute",action:{kind:"cancel"}}).success).toBe(false);
  expect(decisionSchema.safeParse({kind:"clarify",reason:"intent",text:"Reservado"}).success).toBe(false);
 });
});
