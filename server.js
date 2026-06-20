const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

let gameState = {
    players: [], 
    tableCards: [], 
    currentLeaderIdx: 0,
    currentTrump: null,
    roundNum: 1,
    maxRounds: 10,
    state: "LOBBY", // LOBBY, DISCARD, BIDDING, PLAY, SCORING, GAME_COMPLETE
    requiredDiscard: 1,
    scoringSystem: "STANDARD",
    lastWinnerName: "",
    roundSummary: []
};

const ALL_TYPES = ["Diamond", "Apple", "Horseshoe", "Moon", "Rocket", "Star", "Clover", "Rook"];

function buildServerDeck(playerCount) {
    let deck = [];
    let activeTypes = ALL_TYPES.slice(0, playerCount);
    activeTypes.forEach(type => {
        for (let val = 1; val <= 12; val++) {
            deck.push({ value: val, cardType: type, isSuper: false });
        }
    });
    deck.push({ value: 0, cardType: "Super", isSuper: true });
    
    for (let i = deck.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    return deck;
}

function resolveWinner(table, leadType, trump) {
    let trumps = table.filter(p => p.card.cardType === trump);
    if (trumps.length > 0) {
        return trumps.reduce((max, p) => (p.card.value > max.card.value ? p : max), trumps[0]);
    }
    let matches = table.filter(p => p.card.cardType === leadType);
    if (matches.length > 0) {
        return matches.reduce((max, p) => (p.card.value > max.card.value ? p : max), matches[0]);
    }
    return table[0];
}

io.on('connection', (socket) => {
    console.log(`User connected: ${socket.id}`);

    socket.on('joinGame', (playerName) => {
        if (gameState.state !== "LOBBY") {
            socket.emit('alertMessage', "Game already running.");
            return;
        }
        gameState.players.push({
            id: socket.id,
            name: playerName,
            isBot: false,
            hand: [],
            prediction: 0,
            stocks_won: 0,
            score: 0,
            discardsDone: false
        });
        io.emit('stateUpdated', gameState);
    });

    socket.on('startGame', (config) => {
        if (gameState.players.length === 0) return;
        
        gameState.maxRounds = config.maxRounds || 10;
        gameState.scoringSystem = config.scoringSystem || "STANDARD";

        // AUTO-FILL BOT RULE: If room size is below target config, inject AI bots
        let targetCount = config.targetPlayers || 4; 
        let currentHumanCount = gameState.players.length;
        if (currentHumanCount < targetCount) {
            let botsNeeded = targetCount - currentHumanCount;
            for (let i = 0; i < botsNeeded; i++) {
                gameState.players.push({
                    id: `bot_${i}_${Math.floor(Math.random()*1000)}`,
                    name: `Bot CPU ${i + 1}`,
                    isBot: true,
                    hand: [],
                    prediction: 0,
                    stocks_won: 0,
                    score: 0,
                    discardsDone: false
                });
            }
        }

        startNewRound(1);
    });

    function startNewRound(roundNum) {
        gameState.roundNum = roundNum;
        if (roundNum > 10) gameState.requiredDiscard = roundNum - 10;
        else if (roundNum <= 5) gameState.requiredDiscard = roundNum;
        else gameState.requiredDiscard = Math.max(0, 10 - roundNum);

        let deck = buildServerDeck(gameState.players.length);
        let activeTypes = ALL_TYPES.slice(0, gameState.players.length);
        gameState.currentTrump = activeTypes[Math.floor(Math.random() * activeTypes.length)];
        
        gameState.players.forEach(p => {
            p.hand = [];
            p.prediction = undefined;
            p.stocks_won = 0;
            p.discardsDone = false;
            for (let i = 0; i < 10; i++) p.hand.push(deck.pop());
        });

        gameState.tableCards = [];
        gameState.state = "DISCARD";
        io.emit('stateUpdated', gameState);

        // Process Bot Discards immediately
        setTimeout(executeBotDiscards, 800);
    }

    function executeBotDiscards() {
        if (gameState.state !== "DISCARD") return;
        
        gameState.players.forEach(p => {
            if (!p.isBot || p.discardsDone) return;
            
            // Sort weakest to strongest
            p.hand.sort((a, b) => {
                let valA = (a.cardType === gameState.currentTrump || a.isSuper) ? 1 : 0;
                let valB = (b.cardType === gameState.currentTrump || b.isSuper) ? 1 : 0;
                if (valA !== valB) return valA - valB;
                return a.value - b.value;
            });
            p.hand.splice(0, gameState.requiredDiscard);
            p.discardsDone = true;
        });

        if (gameState.players.every(pl => pl.discardsDone)) {
            gameState.state = "BIDDING";
            setTimeout(executeBotBids, 800);
        }
        io.emit('stateUpdated', gameState);
    }

    function executeBotBids() {
        if (gameState.state !== "BIDDING") return;

        let totalBid = 0;
        gameState.players.forEach((p, idx) => {
            if (!p.isBot) {
                if (p.prediction !== undefined) totalBid += p.prediction;
                return;
            }
            
            let trumpCount = p.hand.filter(c => c.cardType === gameState.currentTrump || c.isSuper).length;
            let highCards = p.hand.filter(c => c.value >= 10 && c.cardType !== gameState.currentTrump).length;
            let bid = trumpCount + Math.floor(highCards / 2);

            // Hook penalty check for last position
            if (idx === gameState.players.length - 1) {
                let handSize = p.hand.length;
                let forbidden = handSize - totalBid;
                if (bid === forbidden) {
                    bid = (bid < handSize) ? bid + 1 : Math.max(0, bid - 1);
                }
            }

            p.prediction = bid;
            totalBid += bid;
        });

        if (gameState.players.every(pl => pl.prediction !== undefined)) {
            gameState.state = "PLAY";
            setTimeout(checkNextTurnAction, 500);
        }
        io.emit('stateUpdated', gameState);
    }

    function checkNextTurnAction() {
        if (gameState.state !== "PLAY") return;

        let turnIdx = (gameState.currentLeaderIdx + gameState.tableCards.length) % gameState.players.length;
        let p = gameState.players[turnIdx];

        if (p && p.isBot) {
            executeBotPlay(p);
        }
    }

    function executeBotPlay(botPlayer) {
        let leadCard = gameState.tableCards.length > 0 ? gameState.tableCards[0].card : null;
        let leadType = leadCard ? leadCard.cardType : null;

        // Filter legal moves
        let legalMoves = botPlayer.hand.filter(c => {
            if (c.isSuper || !leadType) return true;
            let hasLead = botPlayer.hand.some(hc => hc.cardType === leadType && !hc.isSuper);
            return hasLead ? c.cardType === leadType : true;
        });

        let superCard = legalMoves.find(c => c.isSuper);
        let chosenCard;

        if (superCard) {
            if (botPlayer.stocks_won < botPlayer.prediction) {
                superCard.cardType = gameState.currentTrump;
                superCard.value = 13;
            } else {
                let activeTypes = ALL_TYPES.slice(0, gameState.players.length);
                let badType = activeTypes.find(t => t !== leadType && t !== gameState.currentTrump) || "None";
                superCard.cardType = badType;
                superCard.value = 0;
            }
            chosenCard = superCard;
        } else {
            legalMoves.sort((a, b) => (botPlayer.stocks_won < botPlayer.prediction) ? b.value - a.value : a.value - b.value);
            chosenCard = legalMoves[0];
        }

        botPlayer.hand = botPlayer.hand.filter(c => c !== chosenCard);
        gameState.tableCards.push({ player: botPlayer, card: chosenCard });

        if (gameState.tableCards.length === gameState.players.length) {
            processTrickResolution();
        } else {
            io.emit('stateUpdated', gameState);
            setTimeout(checkNextTurnAction, 600);
        }
    }

    function processTrickResolution() {
        let leadType = gameState.tableCards[0].card.cardType;
        let winningPlay = resolveWinner(gameState.tableCards, leadType, gameState.currentTrump);
        
        let winner = gameState.players.find(pl => pl.id === winningPlay.player.id);
        winner.stocks_won += 1;
        gameState.lastWinnerName = winner.name;
        
        gameState.currentLeaderIdx = gameState.players.indexOf(winner);
        gameState.state = "WAIT_FOR_CLEAR";
        io.emit('stateUpdated', gameState);
    }

    socket.on('submitDiscards', (indices) => {
        let p = gameState.players.find(pl => pl.id === socket.id);
        if (!p || p.discardsDone) return;
        
        if (indices.length === gameState.requiredDiscard) {
            indices.sort((a, b) => b - a);
            indices.forEach(idx => p.hand.splice(idx, 1));
            p.discardsDone = true;

            if (gameState.players.every(pl => pl.discardsDone)) {
                gameState.state = "BIDDING";
                setTimeout(executeBotBids, 800);
            }
            io.emit('stateUpdated', gameState);
        }
    });

    socket.on('submitBid', (bidValue) => {
        let p = gameState.players.find(pl => pl.id === socket.id);
        if (!p) return;
        p.prediction = bidValue;

        if (gameState.players.every(pl => pl.prediction !== undefined)) {
            gameState.state = "PLAY";
            setTimeout(checkNextTurnAction, 500);
        }
        io.emit('stateUpdated', gameState);
    });

    socket.on('playCard', (payload) => {
        let p = gameState.players.find(pl => pl.id === socket.id);
        if (!p) return;

        let card = p.hand[payload.index];
        if (card.isSuper) {
            card.cardType = payload.superType;
            card.value = payload.superVal;
        }

        p.hand.splice(payload.index, 1);
        gameState.tableCards.push({ player: p, card: card });

        if (gameState.tableCards.length === gameState.players.length) {
            processTrickResolution();
        } else {
            io.emit('stateUpdated', gameState);
            setTimeout(checkNextTurnAction, 600);
        }
    });

    socket.on('clearTrick', () => {
        gameState.tableCards = [];
        if (gameState.players[0].hand.length === 0) {
            calculateScores();
            gameState.state = "SCORING";
        } else {
            gameState.state = "PLAY";
            setTimeout(checkNextTurnAction, 500);
        }
        io.emit('stateUpdated', gameState);
    });

    socket.on('nextRound', () => {
        if (gameState.roundNum >= gameState.maxRounds) {
            gameState.state = "GAME_COMPLETE";
        } else {
            startNewRound(gameState.roundNum + 1);
        }
        io.emit('stateUpdated', gameState);
    });

    function calculateScores() {
        gameState.roundSummary = [];
        gameState.players.forEach(p => {
            let pts = 0;
            if (gameState.scoringSystem === "STANDARD") {
                if (p.stocks_won === p.prediction) pts = 10 + p.stocks_won;
                else if (p.stocks_won < p.prediction) pts = p.stocks_won;
            } else if (gameState.scoringSystem === "HARD_MODE") {
                if (p.stocks_won === p.prediction) pts = 10 + p.stocks_won;
                else if (p.stocks_won < p.prediction) pts = p.stocks_won;
                else pts = -p.stocks_won;
            } else {
                if (p.stocks_won === p.prediction) pts = 10 + p.stocks_won;
                else if (p.stocks_won < p.prediction) pts = p.stocks_won - p.prediction;
                else pts = -p.stocks_won;
            }
            p.score += pts;
            gameState.roundSummary.push({ name: p.name, bid: p.prediction, won: p.stocks_won, pts: pts, total: p.score });
        });
    }

    socket.on('resetGameGlobal', () => {
        gameState = { players: [], tableCards: [], currentLeaderIdx: 0, currentTrump: null, roundNum: 1, maxRounds: 10, state: "LOBBY", requiredDiscard: 1, scoringSystem: "STANDARD", lastWinnerName: "", roundSummary: [] };
        io.emit('stateUpdated', gameState);
    });

    socket.on('disconnect', () => {
        gameState.players = gameState.players.filter(pl => pl.id !== socket.id);
        if (gameState.players.filter(pl => !pl.isBot).length === 0) {
            gameState.state = "LOBBY";
            gameState.players = [];
        }
        io.emit('stateUpdated', gameState);
    });
});

server.listen(3000, () => console.log('Server online with Hybrid AI Fill Engine.'));