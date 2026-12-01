'use client';

import { motion } from 'framer-motion';
import MarketingNav from '@/components/MarketingNav';
import BackgroundParticles from '@/components/BackgroundParticles';
import { MapPin, Phone, Mail, ArrowUpRight } from 'lucide-react';

const fFadeUp = {
  hidden: { opacity: 0, y: 20 },
  visible: { opacity: 1, y: 0, transition: { duration: 0.7, ease: [0.16, 1, 0.3, 1] as const } },
};

const fStagger = {
  visible: { transition: { staggerChildren: 0.1 } },
};

export default function Contact() {
  return (
    <div className="relative min-h-screen bg-[#03050a] text-slate-100 selection:bg-[#7eb8f7]/20 selection:text-[#7eb8f7] overflow-x-hidden">
      <BackgroundParticles />
      <MarketingNav />

      <section className="relative pt-32 pb-24 z-10 px-6 sm:px-10 max-w-7xl mx-auto flex flex-col items-center">
        <motion.div
          initial="hidden"
          animate="visible"
          variants={fStagger}
          className="max-w-3xl flex flex-col gap-6 text-center mb-16"
        >
          <motion.h1
            variants={fFadeUp}
            className="text-4xl sm:text-5xl font-bold tracking-tight font-mono-data"
          >
            connect with our <span className="text-gradient">engineering team</span>
          </motion.h1>

          <motion.p
            variants={fFadeUp}
            className="text-slate-400 text-base max-w-xl mx-auto leading-relaxed"
          >
            Have technical questions about edge deployment, camera integration protocols, or customized AI model training? Reach us directly.
          </motion.p>
        </motion.div>

        <div className="w-full grid grid-cols-1 md:grid-cols-2 gap-12 items-start max-w-5xl">
          <motion.div
            initial={{ opacity: 0, x: -30 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.8, ease: [0.16, 1, 0.3, 1] as const }}
            className="flex flex-col gap-8"
          >
            <div className="flex gap-4 items-start">
              <div className="p-3 rounded-lg bg-[#7eb8f7]/5 border border-[#7eb8f7]/10 text-[#7eb8f7]">
                <MapPin className="w-5 h-5" />
              </div>
              <div>
                <h4 className="text-sm font-bold text-slate-300 font-mono-data lowercase">headquarters</h4>
                <p className="text-sm text-slate-400 mt-1 leading-relaxed">
                  Surveillance Technology Park, Suite 402<br />
                  Silicon Valley, CA 94025
                </p>
              </div>
            </div>

            <div className="flex gap-4 items-start">
              <div className="p-3 rounded-lg bg-[#7eb8f7]/5 border border-[#7eb8f7]/10 text-[#7eb8f7]">
                <Mail className="w-5 h-5" />
              </div>
              <div>
                <h4 className="text-sm font-bold text-slate-300 font-mono-data lowercase">email support</h4>
                <p className="text-sm text-slate-400 mt-1 font-mono-data">
                  engineering@madadvision.ai
                </p>
              </div>
            </div>

            <div className="flex gap-4 items-start">
              <div className="p-3 rounded-lg bg-[#7eb8f7]/5 border border-[#7eb8f7]/10 text-[#7eb8f7]">
                <Phone className="w-5 h-5" />
              </div>
              <div>
                <h4 className="text-sm font-bold text-slate-300 font-mono-data lowercase">direct phone</h4>
                <p className="text-sm text-slate-400 mt-1 font-mono-data">
                  +1 (555) 304-2024
                </p>
              </div>
            </div>
          </motion.div>

          <motion.div
            initial={{ opacity: 0, x: 30 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.8, ease: [0.16, 1, 0.3, 1] as const }}
            className="p-8 rounded-2xl glass flex flex-col gap-5 w-full"
          >
            <h3 className="text-lg font-bold text-slate-100 font-mono-data lowercase">direct engineering channel</h3>
            <p className="text-sm text-slate-400 leading-relaxed">
              Send your RTSP topology, camera count, and deployment environment directly to our engineers via email so inquiries never get lost in a web form.
            </p>
            <a
              href="mailto:engineering@madadvision.ai?subject=Madad%20Vision%20AI%20Deployment%20Inquiry"
              className="mt-2 w-full py-3 rounded-lg bg-[#7eb8f7] hover:bg-[#4a9fe0] text-[#03050a] font-bold flex items-center justify-center gap-2 transition-all shadow-[0_0_20px_rgba(126,184,247,0.15)]"
            >
              Email engineering@madadvision.ai <ArrowUpRight className="w-4 h-4" />
            </a>
          </motion.div>
        </div>
      </section>
    </div>
  );
}
