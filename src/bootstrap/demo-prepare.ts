import {assertDemoEnvironment,prepareDemo,DEMO_TENANT_ID} from "./demo-sandbox.js";
import {AppDataSource} from "../database/data-source.js";
try{
 assertDemoEnvironment();
 await AppDataSource.initialize();
 try{await prepareDemo(AppDataSource);console.log("Barbería ficticia lista: "+DEMO_TENANT_ID);}
 finally{await AppDataSource.destroy();}
}catch{
 console.error("No se pudo preparar la demo. Revisá modo demo y base dedicada; no se muestran credenciales.");process.exitCode=1;
}
