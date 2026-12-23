import {MetaWhatsAppTextSender,WhatsAppSendError} from "./whatsapp.sender.js";
const account={tenantId:"11111111-1111-4111-8111-111111111111",phoneNumberId:"123",wabaId:"456",accessToken:"ficticio",graphVersion:"v23.0",verified:true as const};
describe("Sender oficial WhatsApp (fetch simulado)",()=>{
  it("solicita sólo endpoint oficial, destinatario firme, JSON y no sigue redirects",async()=>{
    const mocked=jest.fn(async()=>new Response(JSON.stringify({messages:[{id:"wamid.ficticio"}]})));
    const sender=new MetaWhatsAppTextSender(mocked as typeof fetch);
    expect(await sender.sendText(account,"5491100000000","Hola")).toEqual({messageId:"wamid.ficticio"});
    const [url,options]=(mocked as jest.Mock).mock.calls[0];
    expect(url).toBe("https://graph.facebook.com/v23.0/123/messages");
    expect(options).toMatchObject({redirect:"error",method:"POST",headers:{authorization:"Bearer ficticio"}});
    expect(JSON.parse(options.body)).toEqual({messaging_product:"whatsapp",recipient_type:"individual",to:"5491100000000",type:"text",text:{body:"Hola",preview_url:false}});
  });
  it.each([[429,"retryable"],[400,"permanent"],[500,"uncertain"]] as const)("clasifica %s como %s",async(status,kind)=>{
    const mocked=jest.fn(async()=>new Response("datos privados",{status}));
    await expect(new MetaWhatsAppTextSender(mocked as typeof fetch).sendText(account,"5491100000000","Hola"))
      .rejects.toMatchObject({kind});
  });
  it("sin recibo de Meta o error de red nunca presume que se envió",async()=>{
    for(const mocked of [
      jest.fn(async()=>new Response("{}")),
      jest.fn(async()=>{throw new Error("secreto interno");})
    ])await expect(new MetaWhatsAppTextSender(mocked as typeof fetch).sendText(account,"5491100000000","Hola"))
      .rejects.toBeInstanceOf(WhatsAppSendError);
  });
});
