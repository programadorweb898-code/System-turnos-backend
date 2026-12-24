import {env} from "../../config/env.js";
import {ReceptionistConversationService} from "../receptionist/receptionist.conversation.service.js";
import {ReceptionistBookingService} from "../receptionist/receptionist.booking.service.js";
import {readTwilioSandboxConfig} from "./twilio.config.js";
import {TwilioSandboxWorker} from "./twilio.worker.js";
import {TwilioSandboxAudio,TwilioSandboxSender} from "./twilio.transport.js";
export function createConfiguredTwilioSandbox(source:NodeJS.ProcessEnv=process.env){
 const config=readTwilioSandboxConfig(source,env.nodeEnv);if(!config)return undefined;
 const conversation=new ReceptionistConversationService({domain:new ReceptionistBookingService()});
 return {config,worker:new TwilioSandboxWorker(config,conversation,new TwilioSandboxSender(config),config.speech?new TwilioSandboxAudio(config):undefined)};
}
