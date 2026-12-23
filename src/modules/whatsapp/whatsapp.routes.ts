import express,{Router} from "express";
import {equalSecret,extractInbound,validSignature} from "./whatsapp.webhook.js";
import {WhatsAppStore} from "./whatsapp.store.js";
import type {WhatsAppAccountResolver} from "./whatsapp.types.js";

export function createWhatsAppWebhookRouter(options:{
  verifyToken:string;appSecret:string;resolveAccount:WhatsAppAccountResolver;store?:WhatsAppStore
}):Router{
  if(!options.verifyToken||!options.appSecret)throw new Error("Configuración de verificación WhatsApp ausente.");
  const router=Router(),store=options.store??new WhatsAppStore();
  router.get("/",(req,res)=>{
    const {["hub.mode"]:mode,["hub.verify_token"]:token,["hub.challenge"]:challenge}=req.query;
    if(mode!=="subscribe"||typeof token!=="string"||typeof challenge!=="string"||challenge.length>256||
      !equalSecret(token,options.verifyToken)){res.sendStatus(403);return;}
    res.type("text/plain").status(200).send(challenge);
  });
  // Montar ANTES de express.json: la firma cubre los bytes exactos del POST.
  router.post("/",express.raw({type:"application/json",limit:"256kb",inflate:false}),async (req,res)=>{
    if(!Buffer.isBuffer(req.body)||!validSignature(req.body,req.header("X-Hub-Signature-256"),options.appSecret)){
      res.sendStatus(401);return;
    }
    let payload:unknown;
    try{payload=JSON.parse(req.body.toString("utf8"))}catch{res.sendStatus(400);return;}
    try{
      const events=await extractInbound(payload,options.resolveAccount);
      if(events.length)await store.enqueue(events); // ACK sólo tras persistencia atómica
      res.sendStatus(200);
    }catch{
      // La redelivery de Meta puede recuperar un fallo de base; sin datos sensibles.
      res.sendStatus(503);
    }
  });
  return router;
}
