const { WebcastPushConnection } = require('tiktok-live-connector');
const WebSocket = require('ws');
const http = require('http');
const https = require('https');
const { URL } = require('url');

// Configuration
const CONFIG = {
    TIKTOK_USERNAME: ["jrpgcontentcreator"],
    WS_PORT: 8081,
    RECONNECT_DELAY: 5000,
    LOG_LEVEL: 'info', // 'debug', 'info', 'warn', 'error'
    EUR_PER_DIAMOND: 0.004 // taux pour logs serveur (affichage euros)
};

// Logger
class Logger {
    static LEVELS = {
        debug: 0,
        info: 1,
        warn: 2,
        error: 3
    };

    static currentLevel = Logger.LEVELS[CONFIG.LOG_LEVEL] || Logger.LEVELS.info;

    static formatMessage(level, message, data = null) {
        const timestamp = new Date().toLocaleTimeString();
        let icon = '';
        
        switch(level) {
            case 'debug': icon = '🔍'; break;
            case 'info': icon = 'ℹ️'; break;
            case 'warn': icon = '⚠️'; break;
            case 'error': icon = '❌'; break;
            default: icon = 'ℹ️';
        }

        let formattedMsg = `${icon} [${timestamp}] ${message}`;
        if (data) {
            try {
                if (typeof data === 'object') {
                    formattedMsg += ` | ${JSON.stringify(data)}`;
                } else {
                    formattedMsg += ` | ${data}`;
                }
            } catch (e) {
                formattedMsg += ' | [Données non affichables]';
            }
        }
        return formattedMsg;
    }

    static log(level, message, data = null) {
        if (Logger.LEVELS[level] >= Logger.currentLevel) {
            const formattedMsg = this.formatMessage(level, message, data);
            console.log(formattedMsg);
            return formattedMsg;
        }
        return null;
    }

    static debug(message, data = null) { return this.log('debug', message, data); }
    static info(message, data = null) { return this.log('info', message, data); }
    static warn(message, data = null) { return this.log('warn', message, data); }
    static error(message, data = null) { return this.log('error', message, data); }
}

// WebSocket Server Manager
class WebSocketManager {
    constructor(port) {
        this.port = port;
        this.server = null; // WebSocket server
        this.httpServer = null; // HTTP server (pour proxy d'images)
        this.initialize();
    }

    initialize() {
        try {
            // Créer un serveur HTTP pour héberger le proxy d'images et le WebSocket
            this.httpServer = http.createServer(this.handleHttpRequest.bind(this));
            this.httpServer.on('error', (err) => {
                Logger.error('Erreur serveur HTTP', err);
            });
            this.httpServer.listen(this.port, () => {
                Logger.info(`Serveur HTTP démarré sur le port ${this.port}`);
            });

            // Attacher le serveur WebSocket sur le serveur HTTP existant
            this.server = new WebSocket.Server({ server: this.httpServer });
            this.server.on('connection', this.handleConnection.bind(this));
            this.server.on('error', this.handleError.bind(this));
            Logger.info(`Serveur WebSocket démarré sur le port ${this.port}`);
        } catch (err) {
            Logger.error(`Erreur lors de l'initialisation du serveur WebSocket`, err);
            throw err;
        }
    }

    // Proxy d'images pour éviter les blocages ORB/CORS
    handleHttpRequest(req, res) {
        try {
            const urlObj = new URL(req.url, `http://localhost:${this.port}`);
            if (urlObj.pathname === '/imgProxy') {
                const targetUrlStr = urlObj.searchParams.get('url');
                if (!targetUrlStr) {
                    res.writeHead(400, { 'Content-Type': 'text/plain' });
                    res.end('Paramètre "url" manquant');
                    return;
                }
                let targetUrl;
                try {
                    targetUrl = new URL(targetUrlStr);
                } catch {
                    res.writeHead(400, { 'Content-Type': 'text/plain' });
                    res.end('URL invalide');
                    return;
                }
                if (!['http:', 'https:'].includes(targetUrl.protocol)) {
                    res.writeHead(415, { 'Content-Type': 'text/plain' });
                    res.end('Protocole non supporté');
                    return;
                }
                const fetcher = targetUrl.protocol === 'https:' ? https : http;
                const request = fetcher.get(targetUrl.toString(), (remoteRes) => {
                    const contentType = remoteRes.headers['content-type'] || 'application/octet-stream';
                    if (!String(contentType).startsWith('image/')) {
                        // Si ce n'est pas une image, ne pas transmettre (évite mauvais affichage)
                        res.writeHead(415, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-cache' });
                        res.end('Contenu non image');
                        remoteRes.resume();
                        return;
                    }
                    res.writeHead(200, {
                        'Content-Type': contentType,
                        'Cache-Control': 'public, max-age=300'
                    });
                    remoteRes.pipe(res);
                });
                request.on('error', (err) => {
                    Logger.warn('Erreur proxy image', { error: String(err) });
                    res.writeHead(502, { 'Content-Type': 'text/plain' });
                    res.end('Erreur de récupération d\'image');
                });
                return;
            }
            // Route par défaut
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('Not Found');
        } catch (err) {
            Logger.error('Erreur handleHttpRequest', err);
            try {
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                res.end('Erreur serveur');
            } catch {}
        }
    }

    handleConnection(ws) {
        Logger.info('Nouvelle connexion UI établie');
        // Envoyer la configuration au nouveau client (taux €/diamant)
        try {
            const cfgMsg = JSON.stringify({
                type: 'config',
                data: { eurPerDiamond: CONFIG.EUR_PER_DIAMOND },
                timestamp: new Date().toISOString()
            });
            ws.send(cfgMsg);
        } catch (err) {
            Logger.warn('Impossible d\'envoyer la config au client', err);
        }
        
        ws.on('error', (err) => {
            Logger.error('Erreur WebSocket client', err);
        });
        
        ws.on('close', () => {
            Logger.debug('Client UI déconnecté');
        });
    }

    handleError(err) {
        Logger.error('Erreur serveur WebSocket', err);
    }

    broadcast(type, content) {
        if (!this.server) return;
        
        try {
            const message = JSON.stringify({
                type,
                data: content,
                timestamp: new Date().toISOString()
            });
            
            let clientCount = 0;
            this.server.clients.forEach(client => {
                if (client.readyState === WebSocket.OPEN) {
                    client.send(message);
                    clientCount++;
                }
            });
            
            Logger.debug(`Message diffusé à ${clientCount} clients`, { type, content });
        } catch (err) {
            Logger.error('Erreur lors de la diffusion du message', err);
        }
    }
    
    // Méthode spécifique pour diffuser les départs
    broadcastDeparture(username, isFollower) {
        this.broadcast('leave', `👋 ${username}${isFollower ? ' (follower)' : ''} a quitté le live`);
    }
}

// TikTok Live Event Handler
class TikTokEventHandler {
    constructor(wsManager) {
        this.wsManager = wsManager;
        this.activeViewers = new Map(); // Pour suivre les spectateurs actifs
        this.giftBuffer = new Map(); // Buffer des cadeaux en streak, clé: nickname:giftName
        this.giftDedup = new Map(); // Anti-doublon rapide: clé: pseudo:giftName:count
    }

    // Table de secours: valeur en diamants par nom de cadeau (si diamondCount absent)
    getDiamondsFromName(name = '') {
        const map = {
            'rose': 1,
            "gant d'or": 10,
            'golden glove': 10,
            'finger heart': 5,
            'perfume': 20,
            'tik tok': 1,
            'tiktok': 1
        };
        const key = String(name).trim().toLowerCase();
        return map[key] || 0;
    }

    // Utilitaires centralisés
    getAvatarUrl(data) {
        try {
            if (!data) return '';
            if (data.profilePictureUrl) return data.profilePictureUrl;
            if (data.userProfile && data.userProfile.profilePictureUrl) return data.userProfile.profilePictureUrl;
            if (data.user && data.user.profilePicture) return data.user.profilePicture;
            if (data.pictureUrl) return data.pictureUrl;
            if (data.sender && data.sender.profilePicture) return data.sender.profilePicture;
            return '';
        } catch {
            return '';
        }
    }

    // Extraction robuste de la valeur unitaire en diamants depuis les différentes
    // structures de données possibles retournées par tiktok-live-connector
    extractDiamondsUnit(data, fallbackName) {
        const candidates = [
            data?.diamondCount,
            data?.giftValue,
            data?.gift?.diamondCount,
            data?.gift?.cost?.diamond,
            data?.giftDetails?.diamondCount,
            data?.gift_details?.diamond_count
        ];
        for (const v of candidates) {
            const n = Number(v);
            if (Number.isFinite(n) && n > 0) return n;
        }
        return this.getDiamondsFromName(fallbackName || data?.giftName || '');
    }

    getNickname(data) {
        try {
            if (!data) return '';
            return (
                data.nickname ||
                data.userProfile?.nickname ||
                data.user?.nickname ||
                data.user?.uniqueId ||
                data.sender?.nickname ||
                ''
            );
        } catch {
            return '';
        }
    }

    updateActiveViewer(nickname, { isFollower = undefined, isSubscriber = undefined, avatarUrl = undefined } = {}) {
        if (!nickname) return;
        const existing = this.activeViewers.get(nickname) || {};
        const updated = {
            joinTime: existing.joinTime || new Date(),
            lastActive: new Date(),
            isFollower: isFollower !== undefined ? isFollower : (existing.isFollower || false),
            isSubscriber: isSubscriber !== undefined ? isSubscriber : (existing.isSubscriber || false),
            avatarUrl: avatarUrl || existing.avatarUrl || ''
        };
        this.activeViewers.set(nickname, updated);
    }

    handleChat(data) {
        try {
            if (!data || !data.nickname || !data.comment) {
                Logger.debug('Données de chat incomplètes', data);
                return;
            }
            
            const { nickname, comment } = data;
            const avatarUrl = this.getAvatarUrl(data);
            this.updateActiveViewer(nickname, { isFollower: data.isFollower || false, avatarUrl });
            
            Logger.info(`💬 ${nickname} dit: ${comment}`);
            
            // Envoyer le message avec l'avatar
            this.wsManager.broadcast('chat', {
                username: nickname,
                message: comment,
                avatarUrl: avatarUrl
            });
        } catch (err) {
            Logger.error('Erreur lors du traitement du chat', err);
        }
    }

    handleMember(data) {
        try {
            if (!data || !data.nickname) {
                Logger.debug('Données de nouveau membre incomplètes', data);
                return;
            }
            
            const { nickname } = data;
            const avatarUrl = this.getAvatarUrl(data);
            this.updateActiveViewer(nickname, { isFollower: true, avatarUrl });
            
            Logger.info(`👋 Bienvenue ${nickname}`);
            
            // Envoyer le message avec l'avatar
            this.wsManager.broadcast('member', {
                username: nickname,
                message: `👋 Bienvenue ${nickname} !`,
                avatarUrl: avatarUrl
            });
            
            // Déjà géré via updateActiveViewer
        } catch (err) {
            Logger.error('Erreur lors du traitement du nouveau membre', err);
        }
    }

    handleFollow(data) {
        try {
            const nickname = this.getNickname(data);
            if (!nickname) {
                Logger.warn('Follow reçu sans pseudo détectable', data);
                return;
            }
            
            const avatarUrl = this.getAvatarUrl(data);
            this.updateActiveViewer(nickname, { isFollower: true, avatarUrl });
            
            Logger.info(`✨ Nouveau follower: ${nickname}`);
            
            // Envoyer le message avec l'avatar
            this.wsManager.broadcast('follow', {
                username: nickname,
                message: `✨ Merci pour le follow, ${nickname} !`,
                avatarUrl: avatarUrl
            });
            // Mise à jour déjà gérée par updateActiveViewer
        } catch (err) {
            Logger.error('Erreur lors du traitement du follow', err);
        }
    }

    handleGift(data) {
        try {
            if (!data) {
                Logger.debug('Données de cadeau invalides');
                return;
            }
            const pseudo = this.getNickname(data) || data.nickname || "Inconnu";
            const giftName = data.giftName || "Gift inconnu";
            const avatarUrl = this.getAvatarUrl(data);
            this.updateActiveViewer(pseudo, { avatarUrl });

            // Valeur unitaire en diamants (priorité: champs natifs, sinon table de secours sur le nom)
            const unitDiamonds = this.extractDiamondsUnit(data, giftName);
            const repeatCount = Number(data.repeatCount || 0);
            const giftCountRaw = Number(data.giftCount || 1);
            const repeatEnd = !!data.repeatEnd;

            // Gestion des streaks: ne compter que l'événement final (repeatEnd=true)
            const bufferKey = `${pseudo}:${giftName}`;
            if (!repeatEnd && repeatCount > 0) {
                // Événement intermédiaire (streak en cours)
                this.giftBuffer.set(bufferKey, { pseudo, giftName, repeatCount, unitDiamonds, avatarUrl, ts: Date.now() });
                Logger.debug(`🎁 Streak en cours: ${pseudo} — ${giftName} x${repeatCount} (en attente de fin)`);
                return; // ne pas diffuser/interpréter pour éviter le double comptage
            }

            // Déterminer la quantité effective
            const effectiveCount = repeatCount > 0 ? repeatCount : giftCountRaw;
            const totalDiamonds = unitDiamonds * (effectiveCount || 1);
            const euros = totalDiamonds * CONFIG.EUR_PER_DIAMOND;

            // Nettoyer le buffer le cas échéant
            if (this.giftBuffer.has(bufferKey)) {
                this.giftBuffer.delete(bufferKey);
            }

            // Anti-doublon: si le même cadeau (même count) arrive ~immédiatement, ignorer
            const dedupKey = `${pseudo}:${giftName}:${effectiveCount}`;
            const now = Date.now();
            const lastTs = this.giftDedup.get(dedupKey) || 0;
            if (now - lastTs < 800) {
                Logger.warn('Doublon cadeau détecté, ignoré', { pseudo, giftName, effectiveCount });
                return;
            }
            this.giftDedup.set(dedupKey, now);

            Logger.info(
                `🎁 ${pseudo} a envoyé: ${giftName} x${effectiveCount} ` +
                `(${unitDiamonds} diamants chacun, total ${totalDiamonds} — ${euros.toFixed(2)}€)`,
                { repeatCount, repeatEnd, giftCount: giftCountRaw }
            );

            // Envoyer le message avec l'avatar
            this.wsManager.broadcast('gift', {
                username: pseudo,
                message: `🎁 ${pseudo} a envoyé: ${giftName} x${effectiveCount}`,
                avatarUrl: avatarUrl,
                giftName: giftName,
                giftCount: effectiveCount,
                giftValue: unitDiamonds,
                totalDiamonds: totalDiamonds,
                giftEuros: euros
            });
        } catch (err) {
            Logger.error('Erreur lors du traitement du cadeau', err);
            this.wsManager.broadcast('gift', {
                message: `🎁 Un cadeau a été reçu!`,
                username: "Inconnu",
                avatarUrl: ""
            });
        }
    }

    handleSub(data) {
        try {
            if (!data) {
                Logger.debug('Données d\'abonnement invalides');
                return;
            }
            
            // Extraire le pseudo avec vérification
            const nickname = data.userProfile?.nickname || data.nickname || "Inconnu";
            const avatarUrl = this.getAvatarUrl(data);
            this.updateActiveViewer(nickname, { isSubscriber: true, avatarUrl });
            
            Logger.info(`⭐ ${nickname} s'est abonné !`);
            
            // Envoyer le message avec l'avatar
            this.wsManager.broadcast('sub', {
                username: nickname,
                message: `⭐ Merci pour l'abonnement, ${nickname} !`,
                avatarUrl: avatarUrl
            });
        } catch (err) {
            Logger.error('Erreur lors du traitement de l\'abonnement', err);
            this.wsManager.broadcast('sub', {
                message: `⭐ Un nouvel abonnement a été reçu!`,
                username: "Inconnu",
                avatarUrl: ""
            });
        }
    }
    
    handleRoomUser(data) {
        try {
            if (!data || !data.eventDetails) {
                Logger.debug('Données d\'événement roomUser incomplètes', data);
                return;
            }
            
            // Traiter les entrées et sorties selon le type d'événement
            const { eventDetails } = data;
            const nickname = data.user?.nickname || "Utilisateur inconnu";
            
            // Vérifier le type d'événement (entrée ou sortie)
            if (eventDetails.action === "leave") {
                // Utilisateur qui quitte le live
                const viewerInfo = this.activeViewers.get(nickname);
                const isFollower = viewerInfo?.isFollower || false;
                
                Logger.info(`👋 ${nickname} a quitté le live (${isFollower ? "follower" : "spectateur"})`);
                this.wsManager.broadcastDeparture(nickname, isFollower);
                
                // Supprimer de la liste des spectateurs actifs
                this.activeViewers.delete(nickname);
            } 
            else if (eventDetails.action === "enter") {
                // Utilisateur qui entre dans le live
                this.updateActiveViewer(nickname, { isFollower: false });
            }
        } catch (err) {
            Logger.error('Erreur lors du traitement de l\'événement roomUser', err);
        }
    }
}

// TikTok Live Connection Manager
class TikTokLiveManager {
    constructor(username) {
        this.username = username;
        const wsPort = Number(process.env.WS_PORT) || CONFIG.WS_PORT;
        this.wsManager = new WebSocketManager(wsPort);
        this.eventHandler = new TikTokEventHandler(this.wsManager);
        this.connection = null;
        this.connectionAttempts = 0;
        this.maxReconnectAttempts = 10;
        this.reconnectDelay = CONFIG.RECONNECT_DELAY;
        
        this.initialize();
    }

    initialize() {
        this.createConnection();
        this.connect();
    }

    createConnection() {
        try {
            this.connection = new WebcastPushConnection(this.username, {
                 fetchRoomInfoOnConnect: true,
                 enableExtendedGiftInfo: true,
                 enableWebsocketUpgrade: true,
                 requestPollingIntervalMs: 2000,
                 clientParams: {
                     app_language: 'fr-FR',
                     device_platform: 'web'
                 }
             });
            
            this.attachEventListeners();
        } catch (err) {
            Logger.error('Erreur lors de la création de la connexion TikTok', err);
            this.scheduleReconnect();
        }
    }

    attachEventListeners() {
         if (!this.connection) return;
         
         // Événements TikTok
         this.connection.on('chat', data => this.eventHandler.handleChat(data));
         this.connection.on('member', data => this.eventHandler.handleMember(data));
         this.connection.on('follow', data => this.eventHandler.handleFollow(data));
         // Fallback: certains connecteurs peuvent émettre un événement 'social' pour les follows
         this.connection.on('social', data => {
             try {
                 const type = data?.eventType || data?.type || '';
                 if (String(type).toLowerCase() === 'follow') {
                     this.eventHandler.handleFollow(data);
                 }
             } catch (e) {
                 Logger.debug('Événement social non exploitable', data);
             }
         });
         this.connection.on('gift', data => this.eventHandler.handleGift(data));
         this.connection.on('subscribe', data => this.eventHandler.handleSub(data));
         this.connection.on('roomUser', data => this.eventHandler.handleRoomUser(data));
         
         // Événements de connexion
         this.connection.on('connected', this.handleConnected.bind(this));
         this.connection.on('disconnected', this.handleDisconnected.bind(this));
         this.connection.on('error', this.handleError.bind(this));
         this.connection.on('streamEnd', this.handleStreamEnd.bind(this));
     }

    async connect() {
        if (!this.connection) {
            this.createConnection();
        }
        
        try {
            this.connectionAttempts++;
            Logger.info(`Tentative de connexion au live TikTok de ${this.username} (${this.connectionAttempts}/${this.maxReconnectAttempts})`);
            
            await this.connection.connect();
        } catch (err) {
            Logger.error(`Échec de la connexion au live TikTok`, err);
            this.scheduleReconnect();
        }
    }

    handleConnected(roomInfo) {
        this.connectionAttempts = 0;
        Logger.info(`✅ Connecté au live TikTok de ${this.username}`, {
            roomId: roomInfo?.roomId,
            viewerCount: roomInfo?.viewerCount
        });
        
        this.wsManager.broadcast('status', `Connecté au live de ${this.username}`);
    }

    handleDisconnected() {
        Logger.warn(`Déconnecté du live TikTok de ${this.username}`);
        this.wsManager.broadcast('status', `Déconnecté du live de ${this.username}`);
        this.scheduleReconnect();
    }

    handleError(err) {
        Logger.error(`Erreur de connexion TikTok`, err);
        this.wsManager.broadcast('status', `Erreur de connexion au live`);
    }

    handleStreamEnd() {
        Logger.info(`Le live de ${this.username} est terminé`);
        this.wsManager.broadcast('status', `Le live de ${this.username} est terminé`);
        this.connection = null;
        this.scheduleReconnect();
    }

    scheduleReconnect() {
        if (this.connectionAttempts >= this.maxReconnectAttempts) {
            Logger.error(`Nombre maximum de tentatives de reconnexion atteint (${this.maxReconnectAttempts})`);
            this.wsManager.broadcast('status', `Échec de connexion après ${this.maxReconnectAttempts} tentatives`);
            return;
        }
        
        const delay = this.reconnectDelay * Math.min(this.connectionAttempts, 5);
        Logger.info(`Tentative de reconnexion dans ${delay/1000} secondes...`);
        this.wsManager.broadcast('status', `Reconnexion dans ${delay/1000}s...`);
        
        setTimeout(() => this.connect(), delay);
    }
}

// Démarrage de l'application
try {
    Logger.info('Démarrage de l\'application TikTok Live Events');
    const usernameFromConfig = Array.isArray(CONFIG.TIKTOK_USERNAME) ? CONFIG.TIKTOK_USERNAME[0] : CONFIG.TIKTOK_USERNAME;
    const configuredUsername = process.env.STREAMER_USERNAME || usernameFromConfig;
    Logger.info(`Streamer configuré: ${configuredUsername}`);
    const wsPortInfo = Number(process.env.WS_PORT) || CONFIG.WS_PORT;
    Logger.info(`Serveur WebSocket configuré sur le port ${wsPortInfo}`);
    const tiktokLive = new TikTokLiveManager(configuredUsername);
} catch (err) {
    Logger.error('Erreur fatale lors du démarrage de l\'application', err);
}
