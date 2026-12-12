import React, { useState } from 'react';

const goal = 40;
const vaults = 5;
const pips = [
  [], [4], [0, 8], [0, 4, 8], [0, 2, 6, 8], [0, 2, 4, 6, 8], [0, 2, 3, 5, 6, 8],
];

function newHeist() {
  return { bank: [] as number[], bag: 0, die: 0, rolls: 0, rescue: true };
}

export function DiceHeistGame() {
  const [game, setGame] = useState(newHeist);
  const { bank, bag, die, rolls, rescue } = game;
  const total = bank.reduce((sum, coins) => sum + coins, 0);
  const won = total >= goal;
  const finished = won || bank.length === vaults;
  const caught = die === 1 && bag > 0;
  const lastVault = bank[bank.length - 1];
  const message = won ? 'Heist complete!' : finished ? 'Out of vaults' : caught ? 'Alarm!'
    : die === 1 ? 'Bag lost!' : die ? `+${die} coins`
    : !bank.length ? 'Roll to begin' : lastVault ? `Banked ${lastVault}` : 'Bag lost!';

  function roll() {
    const value = 1 + Math.floor(Math.random() * 6);
    if (value === 1 && (!rescue || bag === 0)) {
      setGame({ ...game, rolls: rolls + 1, die: value, bag: 0, bank: [...bank, 0] });
    } else {
      setGame({ ...game, rolls: rolls + 1, die: value, bag: value === 1 ? bag : bag + value });
    }
  }

  function closeVault(coins: number, useRescue = false) {
    setGame({ ...game, bank: [...bank, coins], bag: 0, die: 0, rescue: rescue && !useRescue });
  }

  return (
    <div className="dice-heist-game">
      <p className="arcade-help">Bank 40 coins in five vaults. Roll again for more, but a 1 costs your bag. One rescue saves it.</p>
      <div className="dice-heist-table">
        <div className="dice-heist-vaults">
          {Array.from({ length: vaults }, (_, i) =>
            <span key={i} data-current={!finished && bank.length === i}
              aria-label={`Vault ${i + 1}, ${bank[i] ?? 'unopened'}`}>{bank[i] ?? '–'}</span>)}
        </div>
        <svg key={rolls} className="dice-heist-die" viewBox="0 0 60 60" aria-hidden="true" data-alarm={die === 1}>
          <rect x="2" y="2" width="56" height="56" rx="12" stroke="currentColor" strokeWidth="3" fill="var(--nim-bg)" />
          {die === 0 && <path d="M22 22a8 8 0 1 1 12 7q-4 2-4 7m0 8v1"
            fill="none" stroke="currentColor" strokeWidth="5" strokeLinecap="round" />}
          {pips[die].map(i =>
            <circle key={i} cx={14 + i % 3 * 16} cy={14 + Math.floor(i / 3) * 16} r="5" fill="currentColor" />)}
        </svg>
        <strong>{message}</strong>
        <span>Bag {bag} · Rescue {rescue ? 1 : 0}</span>
      </div>
      <p className="session-side-game-status" role="status">
        Bank {total}/{goal} · {vaults - bank.length} left
      </p>
      <div className="dice-heist-actions">
        {finished ? (
          <button type="button" className="arcade-action" onClick={() => setGame(newHeist())}>Play again</button>
        ) : caught ? <>
          <button type="button" className="arcade-action" onClick={() => closeVault(bag, true)}>Rescue {bag}</button>
          <button type="button" className="arcade-action" onClick={() => closeVault(0)}>Lose bag</button>
        </> : <>
          <button type="button" className="arcade-action" onClick={roll}>Roll</button>
          <button type="button" className="arcade-action" disabled={!bag} onClick={() => closeVault(bag)}>Bank {bag}</button>
        </>}
      </div>
    </div>
  );
}
