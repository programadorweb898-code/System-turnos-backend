import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { AppDataSource } from "./database/data-source.js";
import { createConfiguredWhatsAppRuntime, startWhatsAppWorker } from "./config/whatsapp.runtime.js";

import {createConfiguredTwilioSandbox} from "./modules/twilio-sandbox/twilio.runtime.js";

import {assertDemoEnvironment} from "./bootstrap/demo-sandbox.js";

const requiredEnv = [
  ["DATABASE_URL", env.databaseUrl],
  ["JWT_SECRET", env.jwtSecret]
] as const;

for (const [name, value] of requiredEnv) {
  if (!value) {
    console.error(`Falta la variable de entorno requerida: ${name}`);
    process.exit(1);
  }
}

try {
  const demoOnly=process.env.TWILIO_SANDBOX_DEMO_ONLY==="true";
  if(demoOnly)assertDemoEnvironment();
  const whatsapp = demoOnly?undefined:createConfiguredWhatsAppRuntime();
  const twilioSandbox=createConfiguredTwilioSandbox();
  const app = createApp({... (whatsapp?{whatsapp:whatsapp.webhook}:{}),...(twilioSandbox?{twilioSandbox:twilioSandbox.config}:{})});
  await AppDataSource.initialize();

  const server=app.listen(env.port, () => {
    console.log(`Backend ejecutándose en el puerto ${env.port}`);
  });
  const stopWorker=whatsapp?startWhatsAppWorker(whatsapp.worker):undefined;
  const stopTwilio=twilioSandbox?startWhatsAppWorker(twilioSandbox.worker):undefined;
  let stopping=false;
  const shutdown=async()=>{
    if(stopping)return;stopping=true;
    const closed=new Promise<void>(resolve=>server.close(()=>resolve()));
    // Terminar el trabajo en curso antes de cerrar la conexión a PostgreSQL.
    try{await Promise.all([stopWorker?.(),stopTwilio?.()]);await closed;await AppDataSource.destroy();}
    catch{console.error("Error cerrando el backend.");process.exitCode=1;}
  };
  if(whatsapp||twilioSandbox){process.once("SIGTERM",()=>void shutdown());process.once("SIGINT",()=>void shutdown());}
} catch {
  // No imprimir objetos de configuración, tokens, URL de base ni payloads.
  console.error("No se pudo iniciar el backend; revisá la configuración y la base de datos.");
  process.exit(1);
}
