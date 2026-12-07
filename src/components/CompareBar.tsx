import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Scale, X, ArrowRight, Trash2 } from 'lucide-react';
import { useApp } from '../contexts/AppContext';

const HIDDEN_ROUTES = ['/compare', '/cart', '/account', '/login', '/signup', '/admin', '/try-on'];

export const CompareBar: React.FC = () => {
  const { comparison, removeFromCompare, clearCompare } = useApp();
  const location = useLocation();

  if (comparison.length === 0) return null;
  if (HIDDEN_ROUTES.some((route) => location.pathname.startsWith(route))) return null;

  return (
    <div
      className="fixed bottom-16 md:bottom-5 left-3 right-3 z-40 pointer-events-none"
      role="region"
      aria-label="Selected products for comparison"
    >
      <div className="max-w-4xl mx-auto pointer-events-auto bg-[#120F0B]/95 backdrop-blur-md border border-[#2C241B] rounded-2xl shadow-[0_12px_40px_rgba(0,0,0,0.75)] px-3.5 py-2.5 sm:px-5 sm:py-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          {/* Selected Items */}
          <div className="flex items-center gap-2.5 overflow-x-auto no-scrollbar">
            <div className="flex items-center gap-1.5 text-[#D8B47A] flex-shrink-0 pr-1">
              <Scale className="w-4 h-4" />
              <span className="text-[11px] font-bold uppercase tracking-wider">
                Compare ({comparison.length}/4)
              </span>
            </div>

            <div className="flex items-center gap-2">
              {comparison.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center gap-2 bg-[#1A1611] border border-[#2A231A] rounded-lg pl-1.5 pr-1 py-1 flex-shrink-0 max-w-[165px]"
                >
                  <Link
                    to={`/product/${item.id}`}
                    className="flex items-center gap-2 min-w-0 hover:opacity-90"
                    title={item.name}
                  >
                    {item.images?.[0] ? (
                      <img
                        src={item.images[0]}
                        alt={item.name}
                        className="w-6 h-6 rounded object-cover bg-black flex-shrink-0"
                      />
                    ) : (
                      <div className="w-6 h-6 rounded bg-black flex items-center justify-center text-[9px] text-[#D8B47A] flex-shrink-0">
                        ✦
                      </div>
                    )}
                    <span className="text-[11px] text-[#F7F1E7] truncate">{item.name}</span>
                  </Link>
                  <button
                    onClick={() => removeFromCompare(item.id)}
                    className="p-0.5 text-gray-400 hover:text-white rounded transition-colors flex-shrink-0"
                    aria-label={`Remove ${item.name} from comparison`}
                    title={`Remove ${item.name}`}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Actions */}
          <div className="flex items-center justify-end gap-2.5 flex-shrink-0">
            <button
              onClick={clearCompare}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] text-gray-400 hover:text-white hover:bg-[#1B1610] transition-colors"
              aria-label="Clear comparison list"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Clear</span>
            </button>

            <Link
              to="/compare"
              className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-[#D8B47A] hover:bg-[#EBD5A8] text-[#090806] text-[11px] font-bold uppercase tracking-wider transition-colors"
            >
              <span>Compare Now</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
};
