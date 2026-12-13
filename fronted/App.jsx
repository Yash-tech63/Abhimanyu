import React, { lazy, Suspense, useRef, useState, useEffect } from 'react';
import { io } from 'socket.io-client';
import { AppView, Language } from '../backened/types';
import { translations } from '../backened/i18n';
import api, { SERVER_URL, SOCKET_OPTIONS } from './services/api';
import {
  isConsultationOpen,
  requestNotificationPermission,
  showCallNotification,
  startRingtone,
  stopRingtone,
} from './services/callAlerts';
import IncomingCallBanner from './components/IncomingCallBanner';
import Navbar from './components/Navbar';
import Logo from './components/Logo';
import Hero from './components/Hero';
import StoreSection from './components/StoreSection';
import RecordsSection from './components/RecordsSection';
import AskScan from './components/AskScan';
import SpecialistGrid from './components/SpecialistGrid';
import EmergencyBanner from './components/EmergencyBanner';
import CartDrawer from './components/CartDrawer';
import { storage } from './services/storageService';

// Heavy / secondary screens are loaded on demand so the first paint only
// ships what the home page needs (three.js, the AI SDK and the consultation
// room no longer sit in the entry bundle).
const DietPlanView = lazy(() => import('./components/DietPlanView'));
const YogaView = lazy(() => import('./components/YogaView'));
const ProfileView = lazy(() => import('./components/ProfileView'));
const LabReportsView = lazy(() => import('./components/LabReportsView'));
const PrescriptionsView = lazy(() => import('./components/PrescriptionsView'));
const VitalsView = lazy(() => import('./components/VitalsView'));
const NutritionGuideView = lazy(() => import('./components/NutritionGuideView'));
const RemedyHubView = lazy(() => import('./components/RemedyHubView'));
const EquipmentPortal = lazy(() => import('./components/EquipmentPortal'));
const AmbulancePortal = lazy(() => import('./components/AmbulancePortal'));
const FindHospitalView = lazy(() => import('./components/FindHospitalView'));
const LoginForm = lazy(() => import('./components/LoginForm'));
const Doctor = lazy(() => import('./components/Doctor'));
const CleanCutEditor = lazy(() => import('./components/CleanCutEditor'));
const HealthAssistant = lazy(() => import('./components/HealthAssistant'));

const ViewLoader = () => (
  <div className="flex min-h-[50vh] items-center justify-center">
    <div className="flex items-center gap-3 text-sm font-bold text-slate-400">
      <span className="h-5 w-5 animate-spin rounded-full border-2 border-slate-300 border-t-blue-600" />
      Loading…
    </div>
  </div>
);

const App = () => {
  const [currentView, setCurrentView] = useState(AppView.HOME);
  const [lang, setLang] = useState(Language.EN);
  const [isDarkMode, setIsDarkMode] = useState(false);
  const [showLogin, setShowLogin] = useState(false);
  const [showDoctorAuth, setShowDoctorAuth] = useState(false);
  const [equipmentInitialMode, setEquipmentInitialMode] = useState('buy');
  const [isChatbotOpen, setIsChatbotOpen] = useState(false);

  // Global incoming-call prompt (patient side). Lives here so a call is
  // visible from any page, not just the profile/consultation screen.
  const [incomingCall, setIncomingCall] = useState(null);
  const [pendingCall, setPendingCall] = useState(null);
  const [pendingConsultationId, setPendingConsultationId] = useState(null);
  const [authTick, setAuthTick] = useState(0);
  const callSocketRef = useRef(null);

  useEffect(() => {
    // The doctor portal has its own listener; avoid a duplicate patient
    // banner appearing over it.
    if (showDoctorAuth) return undefined;

    const authToken =
      localStorage.getItem('token') ||
      localStorage.getItem('authToken') ||
      localStorage.getItem('accessToken');
    if (!authToken) return undefined;

    const socket = io(SERVER_URL, {
      ...SOCKET_OPTIONS,
      auth: { token: authToken },
    });
    callSocketRef.current = socket;

    socket.on('incoming_call', (payload = {}) => {
      // The open consultation window already rings for this call.
      if (isConsultationOpen(payload.tokenId)) return;

      setIncomingCall(payload);
      startRingtone();
      showCallNotification({
        title: 'Incoming video call',
        body: `${payload.fromName || 'Your doctor'} is calling you.`,
      });
    });

    socket.on('incoming_call_cancelled', () => {
      setIncomingCall(null);
      stopRingtone();
    });

    // Fallback for serverless hosts (Vercel): the socket cannot stay
    // connected there, so ask REST for calls ringing for this user.
    // On hosts with a healthy socket this never fires a request.
    let pollBusy = false;
    let shownTokenId = null;
    const pollIncoming = async () => {
      if (socket.connected || pollBusy) return;
      pollBusy = true;
      try {
        const response = await api.get('/opd/calls/incoming');
        const calls = response.data?.calls || [];
        const call = calls.find((item) => !isConsultationOpen(item.tokenId));
        if (!call) {
          if (shownTokenId) {
            shownTokenId = null;
            setIncomingCall(null);
            stopRingtone();
          }
          return;
        }
        if (shownTokenId === call.tokenId) return;
        shownTokenId = call.tokenId;
        setIncomingCall({
          tokenId: call.tokenId,
          offer: call.offer,
          fromRole: call.callerRole,
          fromName: call.callerName,
          tokenNumber: call.tokenNumber,
          department: call.department,
        });
        startRingtone();
        showCallNotification({
          title: 'Incoming video call',
          body: `${call.callerName || 'Your doctor'} is calling you.`,
        });
      } catch {
        /* keep polling quietly */
      } finally {
        pollBusy = false;
      }
    };
    const pollTimer = setInterval(pollIncoming, 5000);

    const handleAuthChanged = () => setAuthTick((value) => value + 1);
    window.addEventListener('authChanged', handleAuthChanged);

    return () => {
      window.removeEventListener('authChanged', handleAuthChanged);
      clearInterval(pollTimer);
      stopRingtone();
      callSocketRef.current = null;
      socket.disconnect();
    };
  }, [showDoctorAuth, authTick]);

  const joinIncomingCall = () => {
    const payload = incomingCall;
    if (!payload) return;
    requestNotificationPermission();
    stopRingtone();
    setIncomingCall(null);
    // Keep the offer so the consultation can auto-answer on mount.
    setPendingCall(payload);
    setPendingConsultationId(String(payload.tokenId || '') || null);
    setCurrentView(AppView.PROFILE);
  };

  const declineIncomingCall = () => {
    const tokenId = incomingCall?.tokenId;
    if (tokenId) {
      if (callSocketRef.current?.connected) {
        callSocketRef.current.emit('call_rejected', { tokenId });
      } else {
        api.post(`/opd/${tokenId}/call/decline`).catch(() => {});
      }
    }
    stopRingtone();
    setIncomingCall(null);
    setPendingCall(null);
  };

  // Global Cart State & Storage Persistence
  const [cart, setCart] = useState(() => storage.getCartItems());
  const [isCartOpen, setIsCartOpen] = useState(false);
  const [toastMessage, setToastMessage] = useState('');

  useEffect(() => {
    if (isDarkMode) document.documentElement.classList.add('dark');
    else document.documentElement.classList.remove('dark');
  }, [isDarkMode]);

  useEffect(() => {
    storage.setCartItems(cart);
  }, [cart]);

  const showToast = (msg) => {
    setToastMessage(msg);
    setTimeout(() => {
      setToastMessage('');
    }, 3000);
  };

  const handleAddToCart = (product) => {
    setCart((prevCart) => {
      const mode = product.mode || 'buy';
      const existingIndex = prevCart.findIndex((item) => item.id === product.id && (item.mode || 'buy') === mode);

      if (existingIndex > -1) {
        const updated = [...prevCart];
        updated[existingIndex] = {
          ...updated[existingIndex],
          quantity: (updated[existingIndex].quantity || 1) + 1
        };
        return updated;
      } else {
        return [...prevCart, { ...product, mode, quantity: 1 }];
      }
    });

    showToast(`Added "${product.name}" to your Cart! 🛒`);
  };

  const handleRemoveFromCart = (id, mode = 'buy') => {
    setCart((prev) => prev.filter((item) => !(item.id === id && (item.mode || 'buy') === mode)));
  };

  const handleUpdateQuantity = (id, mode = 'buy', delta) => {
    setCart((prevCart) => {
      return prevCart
        .map((item) => {
          if (item.id === id && (item.mode || 'buy') === mode) {
            const newQty = (item.quantity || 1) + delta;
            return newQty > 0 ? { ...item, quantity: newQty } : null;
          }
          return item;
        })
        .filter(Boolean);
    });
  };

  const handleClearCart = () => {
    setCart([]);
  };

  const t = translations[lang].sections;

  const renderHomeContent = () => (
    <div className="space-y-24 pb-24 animate-in fade-in duration-700 bg-slate-50/30 dark:bg-[#070b14]/30">
      <Hero onNavigate={setCurrentView} lang={lang} />

      <div className="max-w-[1440px] mx-auto px-4 md:px-6">
        <EmergencyBanner
          onRequestAmbulance={() => setCurrentView(AppView.AMBULANCE)}
          onFindHospital={() => setCurrentView(AppView.HOSPITALS)}
          lang={lang}
        />
      </div>

      <StoreSection
        onNavigate={setCurrentView}
        lang={lang}
        cart={cart}
        onAddToCart={handleAddToCart}
        onOpenCart={() => setIsCartOpen(true)}
      />

      <AskScan onNavigate={setCurrentView} lang={lang} />

      <div className="max-w-[1440px] mx-auto px-6 space-y-10">
        <div className="flex flex-col md:flex-row md:items-end justify-between gap-6 border-b dark:border-white/5 pb-8">
          <div className="space-y-2">
            <h2 className="text-3xl md:text-4xl font-black text-[#1e2a3a] dark:text-white tracking-tight leading-tight">{t.specialists}</h2>
            <p className="text-slate-500 font-medium text-base md:text-lg">{t.specialistsSub || "Ayushman Bharat verified clinical professionals."}</p>
          </div>
          <button
            onClick={() => setCurrentView(AppView.CONSULT)}
            className="bg-white dark:bg-slate-800 text-[#2f80ed] font-black uppercase text-xs tracking-[0.2em] px-8 py-4 rounded-2xl border border-slate-100 dark:border-white/5 shadow-sm hover:scale-105 transition-all"
          >
            {t.viewAll}
          </button>
        </div>
        <SpecialistGrid onNavigate={setCurrentView} lang={lang} limit={8} />
      </div>

      <RecordsSection onNavigate={setCurrentView} lang={lang} />
    </div>
  );

  const renderView = () => {
    switch (currentView) {
      case AppView.HOME: return renderHomeContent();
      case AppView.WELLNESS:
        return <AskScan onNavigate={setCurrentView} lang={lang} />;
      case AppView.STORE:
        return (
          <StoreSection
            onNavigate={setCurrentView}
            lang={lang}
            cart={cart}
            onAddToCart={handleAddToCart}
            onOpenCart={() => setIsCartOpen(true)}
          />
        );
      case AppView.AMBULANCE: return <AmbulancePortal onBack={() => setCurrentView(AppView.HOME)} lang={lang} />;
      case AppView.SCANNER:
        return (
          <div className="max-w-[1440px] mx-auto py-20 px-6">
            <div className="mb-12 flex items-center gap-6">
              <button onClick={() => setCurrentView(AppView.HOME)} className="w-12 h-12 bg-white dark:bg-slate-800 rounded-xl shadow-sm flex items-center justify-center text-slate-400">➔</button>
              <h2 className="text-3xl font-black text-[#1e2a3a] dark:text-white">AI Seller Studio</h2>
            </div>
            <CleanCutEditor />
          </div>
        );
      case AppView.EQUIPMENT_PORTAL:
        return (
          <EquipmentPortal
            onBack={() => setCurrentView(AppView.HOME)}
            initialMode={equipmentInitialMode}
            lang={lang}
            onAddToCart={handleAddToCart}
          />
        );
      case AppView.DIET_PLAN: return <DietPlanView onBack={() => setCurrentView(AppView.HOME)} />;
      case AppView.YOGA: return <YogaView onBack={() => setCurrentView(AppView.HOME)} />;
      case AppView.ACCOUNT: return <div className="py-20"><RecordsSection onNavigate={setCurrentView} lang={lang} /></div>;
      case AppView.PROFILE: return (
        <ProfileView
          onBack={() => setCurrentView(AppView.ACCOUNT)}
          initialTokenId={pendingConsultationId}
          initialCall={pendingCall}
          onInitialTokenHandled={() => {
            setPendingConsultationId(null);
            setPendingCall(null);
          }}
        />
      );
      case AppView.LAB_REPORTS: return <LabReportsView onBack={() => setCurrentView(AppView.ACCOUNT)} />;
      case AppView.PRESCRIPTIONS: return <PrescriptionsView onBack={() => setCurrentView(AppView.ACCOUNT)} onLaunchScanner={() => setCurrentView(AppView.SCANNER)} />;
      case AppView.VITALS: return <VitalsView onBack={() => setCurrentView(AppView.ACCOUNT)} />;
      case AppView.CONSULT: return <div className="max-w-[1440px] mx-auto px-6 py-20"><SpecialistGrid onNavigate={setCurrentView} lang={lang} /></div>;
      case AppView.NUTRITION_GUIDE: return <NutritionGuideView onBack={() => setCurrentView(AppView.HOME)} onNavigate={setCurrentView} />;
      case AppView.REMEDY_HUB: return <RemedyHubView onBack={() => setCurrentView(AppView.HOME)} onNavigate={setCurrentView} />;
      case AppView.HOSPITALS: return <FindHospitalView onBack={() => setCurrentView(AppView.HOME)} onNavigate={setCurrentView} lang={lang} />;
      default: return renderHomeContent();
    }
  };

  return (
    <div className="min-h-screen bg-[#f8fafc] dark:bg-[#070b14] transition-colors duration-500 flex flex-col font-sans relative">
      <IncomingCallBanner
        call={incomingCall}
        fallbackName="Your doctor"
        joinLabel="Accept"
        onJoin={joinIncomingCall}
        onDecline={declineIncomingCall}
      />

      <Navbar
        currentView={currentView}
        setView={setCurrentView}
        lang={lang}
        setLang={setLang}
        isDarkMode={isDarkMode}
        toggleDarkMode={() => setIsDarkMode(!isDarkMode)}
        onLogin={() => setShowLogin(true)}
        cart={cart}
        onOpenCart={() => setIsCartOpen(true)}
      />

      <main className="flex-1 w-full relative">
        <Suspense fallback={<ViewLoader />}>{renderView()}</Suspense>

        {/* Floating Action Buttons Cluster (AI Chatbot placed directly ABOVE Ambulance SOS) */}
        <div className="fixed bottom-6 right-6 z-[150] flex flex-col items-end gap-3">
          {/* Floating Health Assistant AI Popup Window */}
          {isChatbotOpen && (
            <div className="animate-in slide-in-from-bottom-5 duration-300 shadow-2xl mb-2">
              <Suspense fallback={null}>
                <HealthAssistant lang={lang} onClose={() => setIsChatbotOpen(false)} />
              </Suspense>
            </div>
          )}

          {/* 1. AI Chatbot Floating Button (TOP / ABOVE) */}
          <button
            onClick={() => setIsChatbotOpen(!isChatbotOpen)}
            className="w-16 h-16 sm:w-18 sm:h-18 bg-gradient-to-r from-[#2f80ed] to-blue-600 hover:from-blue-600 hover:to-blue-700 text-white rounded-full flex items-center justify-center text-3xl shadow-[0_12px_35px_rgba(47,128,237,0.6)] border-4 border-white dark:border-slate-800 hover:scale-110 active:scale-95 transition-all group relative animate-bounce"
            style={{ animationDuration: '3s' }}
            title={lang === Language.HI ? "एआई डॉक्टर चैट" : "AI Health Assistant"}
          >
            <span className="group-hover:rotate-12 transition-transform">🤖</span>
            <span className="absolute -top-1 -right-1 flex h-4 w-4">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-blue-400 opacity-75"></span>
              <span className="relative inline-flex rounded-full h-4 w-4 bg-blue-500 border-2 border-white"></span>
            </span>
          </button>

          {/* 2. Emergency SOS Floating Button (BOTTOM / BELOW) */}
          <button
            onClick={() => setCurrentView(AppView.AMBULANCE)}
            className="w-16 h-16 sm:w-18 sm:h-18 bg-red-500 hover:bg-red-600 text-white rounded-full flex items-center justify-center text-3xl shadow-[0_12px_35px_rgba(239,68,68,0.6)] border-4 border-white dark:border-slate-800 hover:scale-110 active:scale-95 transition-all animate-bounce"
            title={lang === Language.HI ? "आपातकालीन एम्बुलेंस SOS" : "Emergency SOS Ambulance"}
          >
            🚑
          </button>
        </div>
      </main>

      {/* Global Slide-Out Cart Drawer */}
      <CartDrawer
        isOpen={isCartOpen}
        onClose={() => setIsCartOpen(false)}
        cart={cart}
        onUpdateQuantity={handleUpdateQuantity}
        onRemoveItem={handleRemoveFromCart}
        onClearCart={handleClearCart}
      />

      {/* Toast Notification for Item Added to Cart */}
      {toastMessage && (
        <div className="fixed bottom-8 left-1/2 -translate-x-1/2 z-[300] bg-slate-900/95 text-white px-6 py-3.5 rounded-full font-bold text-xs shadow-2xl border border-white/20 flex items-center gap-3 animate-in slide-in-from-bottom-5 duration-300">
          <span>{toastMessage}</span>
          <button
            onClick={() => setIsCartOpen(true)}
            className="bg-[#2f80ed] text-white px-3 py-1 rounded-full text-[10px] font-black uppercase tracking-wider hover:bg-blue-600"
          >
            View Cart
          </button>
        </div>
      )}

      {showLogin && (
        <Suspense fallback={null}>
          <LoginForm
            onClose={() => setShowLogin(false)}
            onDoctorClick={() => {
              setShowLogin(false);
              setShowDoctorAuth(true);
            }}
          />
        </Suspense>
      )}

      {showDoctorAuth && (
        <Suspense fallback={null}>
          <Doctor onClose={() => setShowDoctorAuth(false)} />
        </Suspense>
      )}

      <footer className="bg-white dark:bg-[#070b14] border-t dark:border-white/5 py-12 px-6">
        <div className="max-w-[1440px] mx-auto flex flex-col md:flex-row justify-between items-center gap-8 text-[10px] font-black uppercase tracking-widest text-slate-300">
          <div className="flex items-center gap-3">
            <Logo className="w-10 h-10" />
            <span className="text-2xl font-mono font-black text-[#2f80ed] tracking-tighter">Abhimanyu</span>
          </div>
          <div className="flex gap-10">
            <a href="#" className="hover:text-[#2f80ed] transition-colors">Emergency Network</a>
            <a href="#" className="hover:text-[#2f80ed] transition-colors">Ayushman Bharat API</a>
          </div>
          <p>© 2026 Abhimanyu Health Stack</p>
        </div>
      </footer>
    </div>
  );
};

export default App;
