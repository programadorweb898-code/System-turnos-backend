import {Router} from "express";
import {rateLimit} from "express-rate-limit";
import {requireAuthentication} from "../auth/auth.middleware.js";
import {simulationSchema} from "./receptionist.conversation.validation.js";
import {messageFingerprint,ReceptionistConversationService,type ReceptionistDependencies} from "./receptionist.conversation.service.js";
import {ReceptionistConversationError,type ReceptionistCustomerContext} from "./receptionist.conversation.types.js";

const limiter=()=>rateLimit({windowMs:60_000,limit:30,keyGenerator:req=>req.authenticatedUser!.id,
 standardHeaders:"draft-8",legacyHeaders:false,message:{error:{code:"RATE_LIMIT_EXCEEDED",message:"Demasiadas solicitudes. Intente más tarde."}}});
export function createReceptionistRouter(deps:ReceptionistDependencies):Router{
 const router=Router(),service=new ReceptionistConversationService(deps);
 router.post("/simulate",requireAuthentication(),limiter(),async(req,res)=>{
  res.setHeader("Cache-Control","no-store");
  const parsed=simulationSchema.safeParse(req.body);
  if(!parsed.success){res.status(400).json({error:{code:"INVALID_REQUEST",message:"Los datos del simulador no son válidos."}});return;}
  const {customerRef,phone,messageId,input}=parsed.data;
  const ctx:ReceptionistCustomerContext={tenantId:req.authenticatedUser!.tenantId,channel:"simulator",customerKey:customerRef,phone};
  try{
   const result=await service.process(ctx,messageId,input,messageFingerprint(ctx,input,req.body.input.text));
   res.status(result.status).json(result.body);
  }catch(e){
   if(e instanceof ReceptionistConversationError){res.status(e.status).json({error:{code:e.code,message:e.message}});return;}
   // Nunca incluir texto de cliente, contextos ni consultas en el logger.
   res.status(503).json({error:{code:"RECEPTIONIST_UNAVAILABLE",message:"El recepcionista no está disponible."}});
  }
 });
 return router;
}
