import React, { useState, useCallback, useEffect } from 'react';
import RafflePage from './components/RafflePage';
import AuthPage from './components/AuthPage';
import MyNumbersPage from './components/MyNumbersPage';
import PaymentPage from './components/PaymentPage';
import ResultsPage from './components/ResultsPage';
import RulesPage from './components/RulesPage';
import ContactPage from './components/ContactPage';
import AccountPage from './components/AccountPage';
import BottomNav from './components/BottomNav';
import Header from './components/Header';
import RaffleList from './components/RaffleList';
import Footer from './components/Footer';
import { AppView, AuthMode, Raffle, SiteSettings, User } from './types';
import { apiRequest, SESSION_EXPIRED_EVENT } from './services/api';

// Sessão salva no navegador para não deslogar ao recarregar a página.
// Só guarda nome/e-mail e o token; o token expira sozinho (padrão 2 dias).
const SESSION_KEY = 'rafflehub.session';
// Última identidade visual recebida do servidor (logo do cabeçalho e do rodapé)
const SETTINGS_KEY = 'rafflehub.settings';
const readCachedSettings = (): SiteSettings | null => {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
    return saved && typeof saved === 'object' && (saved.logoUrl === null || typeof saved.logoUrl === 'string') ? saved : null;
  } catch {
    return null;
  }
};

const tokenIsValid = (token: string): boolean => {
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.exp === 'number' && payload.exp * 1000 > Date.now() + 60_000;
  } catch {
    return false;
  }
};

const loadSession = (): { user: User; token: string } | null => {
  try {
    const saved = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    if (saved && typeof saved.token === 'string' && saved.user && tokenIsValid(saved.token)) {
      return { user: { name: String(saved.user.name || ''), email: String(saved.user.email || '') }, token: saved.token };
    }
  } catch {
    // armazenamento indisponível (modo anônimo, bloqueado etc.)
  }
  try { localStorage.removeItem(SESSION_KEY); } catch { /* ignora */ }
  return null;
};

const saveSession = (session: { user: User; token: string } | null) => {
  try {
    if (session) {
      localStorage.setItem(SESSION_KEY, JSON.stringify({ user: { name: session.user.name, email: session.user.email }, token: session.token }));
    } else {
      localStorage.removeItem(SESSION_KEY);
    }
  } catch {
    // sem armazenamento: a sessão só dura até recarregar a página
  }
};

// Site do cliente. Toda a parte administrativa fica no painel do backend (/admin).
const App: React.FC = () => {
  const [initialSession] = useState(loadSession);
  const [currentView, setCurrentView] = useState<AppView>(AppView.RAFFLE);
  const [selectedQuotas, setSelectedQuotas] = useState<number>(0);
  const [currentUser, setCurrentUser] = useState<User | null>(initialSession?.user ?? null);
  const [authToken, setAuthToken] = useState<string | null>(initialSession?.token ?? null);
  const [selectedRaffle, setSelectedRaffle] = useState<Raffle | null>(null);
  // Quantidade pré-escolhida ao clicar num combo do card + contador para remontar a página da rifa
  const [initialQuantity, setInitialQuantity] = useState<number>(0);
  const [selectionKey, setSelectionKey] = useState<number>(0);
  // Tela de login/cadastro: modo inicial e para onde voltar depois de entrar
  const [authMode, setAuthMode] = useState<AuthMode>(AuthMode.REGISTER);
  const [afterAuthView, setAfterAuthView] = useState<AppView>(AppView.RAFFLE);
  // Identidade visual (logo do cabeçalho) configurada no painel admin. A última
  // recebida fica guardada no aparelho: na próxima visita a logo certa aparece na
  // hora, sem piscar o nome padrão. null = ainda não sabemos qual é a logo.
  const [settings, setSettings] = useState<SiteSettings | null>(readCachedSettings);

  useEffect(() => {
    apiRequest<{ success: boolean; data: SiteSettings }>('/settings')
      .then((res) => {
        setSettings(res.data);
        try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(res.data)); } catch { /* ignora */ }
      })
      // Sem resposta: fica a guardada; se não houver nenhuma, mostra o visual padrão
      .catch(() => setSettings((prev) => prev ?? { logoUrl: null }));
  }, []);

  const openAuth = useCallback((mode: AuthMode, returnTo: AppView) => {
    setAuthMode(mode);
    setAfterAuthView(returnTo);
    setCurrentView(AppView.AUTH);
  }, []);

  const handlePurchaseClick = useCallback((quotas: number) => {
    setSelectedQuotas(quotas);
    if (authToken) {
      setCurrentView(AppView.PAYMENT);
    } else {
      openAuth(AuthMode.REGISTER, AppView.PAYMENT);
    }
  }, [authToken, openAuth]);

  const handleAuthSuccess = useCallback((user: User, token: string) => {
    setCurrentUser(user);
    setAuthToken(token);
    saveSession({ user, token });
    const canPay = afterAuthView === AppView.PAYMENT && selectedQuotas > 0 && selectedRaffle;
    setCurrentView(canPay ? AppView.PAYMENT : afterAuthView === AppView.PAYMENT ? AppView.RAFFLE : afterAuthView);
  }, [afterAuthView, selectedQuotas, selectedRaffle]);

  const handleRaffleSelect = useCallback((raffle: Raffle, quantity = 0) => {
    setSelectedRaffle(raffle);
    setInitialQuantity(quantity);
    setSelectionKey((k) => k + 1);
    setCurrentView(AppView.RAFFLE);
  }, []);

  const handleNavigate = useCallback((view: AppView) => {
    if ((view === AppView.MY_NUMBERS || view === AppView.ACCOUNT) && !authToken) {
      setSelectedQuotas(0);
      openAuth(AuthMode.LOGIN, view);
    } else {
      setCurrentView(view);
    }
  }, [authToken, openAuth]);

  const handleLogout = useCallback(() => {
    // Invalida o login no servidor também (se o token tiver vazado, deixa de valer)
    if (authToken) apiRequest('/auth/logout', { method: 'POST', token: authToken }).catch(() => {});
    saveSession(null);
    setCurrentUser(null);
    setAuthToken(null);
    setSelectedQuotas(0);
    setCurrentView(AppView.RAFFLE);
  }, [authToken]);

  // O servidor recusou o login salvo (expirou ou a senha foi trocada): sai e pede login de novo
  useEffect(() => {
    const onExpired = () => {
      saveSession(null);
      setCurrentUser(null);
      setAuthToken(null);
      setSelectedQuotas(0);
      openAuth(AuthMode.LOGIN, AppView.MY_NUMBERS);
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, [openAuth]);

  const goToRaffles = useCallback(() => setCurrentView(AppView.RAFFLE), []);

  // Área do cliente: nome/e-mail alterados atualizam o cabeçalho e a sessão salva
  const handleProfileUpdated = useCallback((user: User) => {
    setCurrentUser((prev) => ({ ...prev, ...user }));
    if (authToken) saveSession({ user, token: authToken });
  }, [authToken]);

  // Senha trocada: o servidor devolve um login novo (os antigos deixam de valer)
  const handleSessionRenewed = useCallback((user: User, token: string) => {
    setCurrentUser(user);
    setAuthToken(token);
    saveSession({ user, token });
  }, []);

  // Lista atualizada: a rifa aberta recebe os números atuais (vendidas/disponíveis).
  // Se ela saiu da lista (encerrada/desativada), é fechada.
  const handleRafflesLoaded = useCallback((list: Raffle[]) => {
    setSelectedRaffle((prev) => (prev ? list.find((r) => r.id === prev.id) ?? null : prev));
  }, []);

  const renderContent = () => {
    switch (currentView) {
      case AppView.AUTH:
        return (
          <AuthPage
            key={authMode}
            initialMode={authMode}
            onBack={goToRaffles}
            onAuthSuccess={handleAuthSuccess}
          />
        );

      case AppView.PAYMENT:
        if (!selectedRaffle || !authToken || selectedQuotas <= 0) {
          return null;
        }
        return (
          <PaymentPage
            raffleId={selectedRaffle.id}
            raffleTitle={selectedRaffle.title}
            quantity={selectedQuotas}
            totalPrice={selectedQuotas * selectedRaffle.pricePerQuota}
            authToken={authToken}
            onBack={goToRaffles}
            onGoToMyNumbers={() => {
              setSelectedQuotas(0);
              setCurrentView(AppView.MY_NUMBERS);
            }}
          />
        );

      case AppView.MY_NUMBERS:
        if (!currentUser || !authToken) return null;
        return <MyNumbersPage user={currentUser} authToken={authToken} onNewPurchase={goToRaffles} />;

      case AppView.ACCOUNT:
        if (!currentUser || !authToken) return null;
        return (
          <AccountPage
            authToken={authToken}
            onBack={goToRaffles}
            onProfileUpdated={handleProfileUpdated}
            onSessionRenewed={handleSessionRenewed}
          />
        );

      case AppView.RESULTS:
        return <ResultsPage onBack={goToRaffles} />;

      case AppView.RULES:
        return <RulesPage onBack={goToRaffles} />;

      case AppView.CONTACT:
        return (
          <ContactPage
            key={authToken ? 'logado' : 'visitante'}
            user={currentUser}
            authToken={authToken}
            onBack={goToRaffles}
            onLogin={() => openAuth(AuthMode.LOGIN, AppView.CONTACT)}
            onRegister={() => openAuth(AuthMode.REGISTER, AppView.CONTACT)}
          />
        );

      case AppView.RAFFLE:
      default:
        return (
          <div className="space-y-8">
            <RaffleList
              onRaffleSelect={handleRaffleSelect}
              onLoaded={handleRafflesLoaded}
              // Abriu outra rifa na lista: fecha a área de compra da anterior
              onOpenChange={(id) => setSelectedRaffle((prev) => (prev && prev.id !== id ? null : prev))}
            />
            {selectedRaffle && (
              <div className="mt-8">
                <RafflePage
                  key={`${selectedRaffle.id}-${selectionKey}`}
                  raffle={selectedRaffle}
                  initialQuantity={initialQuantity}
                  onPurchase={handlePurchaseClick}
                />
              </div>
            )}
            {/* Fim da página: atendimento, avisos e as logos do rodapé (painel → Configurações) */}
            <Footer onNavigate={handleNavigate} logos={settings?.footerLogos} />
          </div>
        );
    }
  };

  return (
    // Espaço no fim = altura exata da barra fixa (64 px) + área segura do iPhone:
    // o fim da página (copyright) fica logo acima da barra, sem vão em branco
    <div className="min-h-screen bg-white px-4 flex flex-col items-center" style={{ paddingBottom: 'calc(64px + env(safe-area-inset-bottom))' }}>
      <Header
        user={currentUser}
        logoUrl={settings ? settings.logoUrl : undefined}
        onHome={goToRaffles}
        onLogin={() => openAuth(AuthMode.LOGIN, AppView.RAFFLE)}
        onRegister={() => openAuth(AuthMode.REGISTER, AppView.RAFFLE)}
        onMyNumbers={() => handleNavigate(AppView.MY_NUMBERS)}
        onAccount={() => handleNavigate(AppView.ACCOUNT)}
        onLogout={handleLogout}
      />
      <main className="w-full max-w-4xl mx-auto">
        {renderContent()}
      </main>
      <BottomNav
        current={currentView}
        onNavigate={(view) => {
          if (view === AppView.RAFFLE) {
            // "Início": volta para a lista de rifas, no topo
            setSelectedRaffle(null);
            window.scrollTo({ top: 0 });
          }
          handleNavigate(view);
        }}
      />
    </div>
  );
};

export default App;
