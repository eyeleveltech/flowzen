import React, { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X, Check, ChevronsUpDown } from 'lucide-react';
import { useMediaQuery } from '@/hooks/use-media-query';
import { useIsMobile } from '@/hooks/use-breakpoint';
import { Drawer } from '@/components/ui/drawer';
import { cn } from '@/lib/utils';
import { Icon } from '@/components/ui/icon';

export interface Option {
  value: string;
  label: string;
  /** A second line under the label — a person's designation, usually. Same field name as `Select`'s. */
  sublabel?: string;
  /** Initials for the round badge. `Select` calls this `avatar`; this one predates it. */
  image?: string;
  icon?: React.ReactNode;
  colorClass?: string;
  capacity?: number;
  isOverloaded?: boolean;
}

interface MultiSelectProps {
  id?: string;
  options: Option[];
  value: string[];
  onChange: (value: string[]) => void;
  placeholder?: string;
  // compact = fixed-height trigger with a "N selected" summary (good for filter bars).
  // false = the chip trigger that grows as you add items (good for tall forms).
  compact?: boolean;
  showSelectAll?: boolean;
  triggerClassName?: string;
  /** Accessible name when no visible label sits beside it. */
  ariaLabel?: string;
}

export function MultiSelect({ id, options, value, onChange, placeholder = 'Select...', compact = true, showSelectAll = true, triggerClassName, ariaLabel }: MultiSelectProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [search, setSearch] = useState('');
  const containerRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const [rect, setRect] = useState<DOMRect | null>(null);
  const isMobile = useIsMobile();

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      const t = event.target as Node;
      // If click target is inside a portaled select dropdown or drawer, ignore it.
      if (t instanceof HTMLElement && (t.closest('.multiselect-drawer') || t.closest('[data-multiselect-dropdown]'))) {
        return;
      }
      // The dropdown is portaled to <body>, so check it too (not just the trigger).
      if (
        containerRef.current && !containerRef.current.contains(t) &&
        (!dropdownRef.current || !dropdownRef.current.contains(t))
      ) {
        setIsOpen(false);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Reset the search box each time the dropdown closes.
  useEffect(() => {
    if (!isOpen) setSearch('');
  }, [isOpen]);

  // Capture the trigger position when opening, so the portaled dropdown can anchor to it.
  useEffect(() => {
    if (isOpen && containerRef.current) setRect(containerRef.current.getBoundingClientRect());
  }, [isOpen]);

  // Close on outside scroll (but not when scrolling within the dropdown list).
  useEffect(() => {
    if (!isOpen) return;
    const onScroll = (e: Event) => {
      if ((e.target as HTMLElement)?.closest?.('[data-multiselect-dropdown]')) return;
      setIsOpen(false);
    };
    window.addEventListener('scroll', onScroll, true);
    return () => window.removeEventListener('scroll', onScroll, true);
  }, [isOpen]);

  // Flip the dropdown upward when there isn't room below, and clamp its height to the viewport.
  const DROPDOWN_MAX = 260;
  const viewportH = typeof window !== 'undefined' ? window.innerHeight : 0;
  const spaceBelow = rect ? viewportH - rect.bottom : 0;
  const spaceAbove = rect ? rect.top : 0;
  const openUp = rect ? spaceBelow < Math.min(DROPDOWN_MAX, 220) && spaceAbove > spaceBelow : false;
  const dropdownMaxHeight = rect ? Math.max(140, Math.min(DROPDOWN_MAX, (openUp ? spaceAbove : spaceBelow) - 16)) : DROPDOWN_MAX;

  const selectedOptions = options.filter(opt => value.includes(opt.value));
  // Matches the second line too — typing "designer" should find the designers.
  const filteredOptions = options.filter((opt) => {
    const q = search.toLowerCase();
    return opt.label.toLowerCase().includes(q) || (opt.sublabel?.toLowerCase().includes(q) ?? false);
  });

  const handleSelect = (optionValue: string) => {
    if (value.includes(optionValue)) {
      onChange(value.filter(v => v !== optionValue));
    } else {
      onChange([...value, optionValue]);
    }
  };

  const handleRemove = (e: React.MouseEvent, optionValue: string) => {
    e.stopPropagation();
    onChange(value.filter(v => v !== optionValue));
  };

  return (
    <div className="relative" ref={containerRef}>
      {compact ? (
        // Fixed-height summary trigger — keeps filter bars aligned regardless of selection.
        //
        // `aria-label` falls back to the placeholder, as the chip trigger below
        // already did. This branch used the placeholder ALONE, so the prop
        // documented as "accessible name when no visible label sits beside it"
        // did nothing in the one mode whose own comment says it is for filter
        // bars — where, by definition, no visible label sits beside it. Two
        // filters in a row were both named after their placeholders.
        <button
          id={id}
          type="button"
          role="combobox"
          aria-haspopup="listbox"
          aria-expanded={isOpen}
          aria-label={ariaLabel ?? placeholder}
          onClick={() => setIsOpen((o) => !o)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') { e.preventDefault(); setIsOpen(true); }
            if (e.key === 'Escape') setIsOpen(false);
          }}
          className={cn(
            "flex h-10.5 w-full items-center justify-between rounded-button border border-border bg-white px-4 text-sm outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/25 focus-visible:ring-offset-1 transition-colors duration-150 motion-reduce:transition-none text-left",
            triggerClassName
          )}
        >
          <span className={`min-w-0 truncate ${selectedOptions.length === 0 ? 'text-secondary' : 'text-primary'}`}>
            {selectedOptions.length === 0
              ? placeholder
              : selectedOptions.length === 1
                ? selectedOptions[0].label
                : `${selectedOptions.length} selected`}
          </span>
          <Icon as={ChevronsUpDown} size="md" className="shrink-0 text-secondary ml-2" />
        </button>
      ) : (
        <div
          id={id}
          className="min-h-10.5 w-full rounded-card border border-border bg-white px-3 py-2 text-sm text-primary cursor-pointer flex flex-wrap gap-2 items-center transition-colors duration-150 motion-reduce:transition-none focus-within:border-primary focus-within:ring-2 focus-within:ring-primary/25 focus-within:ring-offset-1"
          onClick={() => setIsOpen(true)}
        >
          {selectedOptions.length === 0 && (
            <span className="text-secondary px-1">{placeholder}</span>
          )}

          {selectedOptions.map(opt => (
            <span
              key={opt.value}
              className="flex items-center gap-1 bg-subtle text-body px-2 py-1 rounded-lg text-xs font-medium"
            >
              {opt.icon && <span className="shrink-0 text-primary flex items-center">{opt.icon}</span>}
              {opt.image && <div className={`h-4 w-4 rounded-full flex items-center justify-center text-micro font-semibold ${opt.colorClass || 'bg-subtle text-primary border border-border'}`}>{opt.image}</div>}
              {opt.label}
              <button
                type="button"
                aria-label={`Remove ${opt.label}`}
                onClick={(e) => handleRemove(e, opt.value)}
                className="hover:bg-border rounded-full p-0.5 outline-none focus-visible:ring-2 focus-visible:ring-primary/25"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}

          <input
            type="text"
            role="combobox"
            aria-expanded={isOpen}
            aria-haspopup="listbox"
            aria-label={ariaLabel ?? placeholder}
            className="flex-1 min-w-12.5 bg-transparent outline-none text-sm placeholder:text-secondary"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={selectedOptions.length === 0 ? "" : "Search..."}
            onFocus={() => setIsOpen(true)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown' && isOpen) {
                e.preventDefault();
                const first = containerRef.current?.querySelector('[role="option"]') as HTMLElement;
                if (first) first.focus();
              }
              if (e.key === 'Escape') {
                setIsOpen(false);
              }
            }}
          />

          <div className="ml-auto flex items-center shrink-0">
            <Icon as={ChevronsUpDown} size="md" className="text-secondary" />
          </div>
        </div>
      )}

      {isOpen && isMobile ? (
        <Drawer isOpen={isOpen} onClose={() => setIsOpen(false)} title={placeholder} className="multiselect-drawer">
          <div className="flex flex-col space-y-1 mb-4">
            {compact && options.length > 7 && (
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search..."
                aria-label="Search options"
                className="w-full rounded-input border border-border bg-white py-2.5 px-3 text-base text-primary outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/25 focus-visible:ring-offset-1 mb-2"
              />
            )}
            {filteredOptions.length === 0 ? (
              <div className="px-4 py-2.5 text-sm text-secondary">No results found.</div>
            ) : (
              <>
                {showSelectAll && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (value.length === options.length) {
                        onChange([]);
                      } else {
                        onChange(options.map(o => o.value));
                      }
                    }}
                    className="flex w-full items-center text-left gap-3 px-4 py-3.5 rounded-button text-base transition-colors text-primary active:bg-surface font-semibold border-b border-border/50 mb-1"
                  >
                    <div className={`flex items-center justify-center h-5 w-5 rounded border shrink-0 ${value.length === options.length ? 'bg-primary border-primary' : 'border-line'}`}>
                      {value.length === options.length && <Icon as={Check} size="sm" className="text-white" />}
                    </div>
                    <span>Select All</span>
                  </button>
                )}
                {filteredOptions.map((opt) => {
                  const isSelected = value.includes(opt.value);
                  return (
                    <button
                      type="button"
                      key={opt.value}
                      onClick={(e) => { e.stopPropagation(); handleSelect(opt.value); }}
                      className={`flex w-full items-center text-left gap-3 px-4 py-3.5 rounded-button text-base transition-colors ${isSelected
                          ? 'bg-subtle text-primary font-semibold'
                          : 'text-body active:bg-surface'
                        }`}
                    >
                      <div className={`flex items-center justify-center h-5 w-5 rounded border shrink-0 ${isSelected ? 'bg-primary border-primary' : 'border-line'}`}>
                        {isSelected && <Icon as={Check} size="sm" className="text-white" />}
                      </div>
                      {opt.icon && <span className="shrink-0 text-secondary flex items-center">{opt.icon}</span>}
                      {opt.image && <div className={`h-7 w-7 shrink-0 rounded-full flex items-center justify-center text-micro font-semibold ${opt.colorClass || 'bg-subtle text-primary border border-border'}`}>{opt.image}</div>}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{opt.label}</span>
                        {opt.sublabel && <span className="block truncate text-xs text-secondary">{opt.sublabel}</span>}
                      </span>
                      {opt.capacity !== undefined && (
                        <span className="flex items-center gap-1.5 shrink-0 ml-2" title={`Capacity: ${opt.capacity}%`}>
                          <span className={`h-2 w-2 rounded-full ${opt.isOverloaded || opt.capacity > 80 ? 'bg-danger' : opt.capacity > 50 ? 'bg-warning' : 'bg-success'}`} />
                          <span className="text-xs font-medium text-secondary">{opt.capacity}%</span>
                        </span>
                      )}
                    </button>
                  );
                })}
              </>
            )}
          </div>
        </Drawer>
      ) : (
        typeof document !== 'undefined' && isOpen && createPortal(
          <div
            ref={dropdownRef}
            data-multiselect-dropdown
            role="listbox"
            aria-multiselectable="true"
            className="fixed z-9999 overflow-y-auto rounded-card border border-border bg-white py-1.5"
            style={{
              width: rect ? Math.max(rect.width, 200) : 'auto',
              left: rect ? rect.left : 0,
              maxHeight: dropdownMaxHeight,
              ...(openUp
                ? { bottom: rect ? viewportH - rect.top + 8 : 0 }
                : { top: rect ? rect.bottom + 8 : 0 }),
            }}
          >
            {compact && options.length > 7 && (
              <div className="sticky top-0 z-10 -mt-1.5 mb-1 bg-white px-1.5 pt-1.5 pb-1.5 border-b border-subtle">
                <input
                  autoFocus
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search..."
                  aria-label="Search options"
                  className="w-full rounded-lg border border-border bg-white py-1.5 px-2.5 text-sm text-primary outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/25 focus-visible:ring-offset-1"
                />
              </div>
            )}
            {filteredOptions.length === 0 ? (
              <div className="px-4 py-2.5 text-sm text-secondary">No results found.</div>
            ) : (
              <>
                {showSelectAll && (
                  <div
                    className="flex items-center gap-2 mx-1.5 px-3 py-2 rounded-lg text-sm cursor-pointer hover:bg-surface text-primary font-medium transition-colors border-b border-border/50 mb-1 pb-2"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (value.length === options.length) {
                        onChange([]);
                      } else {
                        onChange(options.map(o => o.value));
                      }
                    }}
                  >
                    <div className={`flex items-center justify-center h-4 w-4 rounded border shrink-0 ${value.length === options.length ? 'bg-primary border-primary' : 'border-line'}`}>
                      {value.length === options.length && <Check className="h-3 w-3 text-white" />}
                    </div>
                    <span>Select All</span>
                  </div>
                )}
                {filteredOptions.map(opt => {
                  const isSelected = value.includes(opt.value);
                  return (
                    <div
                      key={opt.value}
                      role="option"
                      tabIndex={isOpen ? 0 : -1}
                      aria-selected={isSelected}
                      className="flex items-center gap-2 mx-1.5 px-3 py-2 rounded-lg text-sm cursor-pointer hover:bg-surface focus:bg-surface focus:ring-2 focus:ring-inset focus:ring-primary/10 outline-none transition-colors"
                      onClick={(e) => { e.stopPropagation(); handleSelect(opt.value); }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          handleSelect(opt.value);
                        }
                        if (e.key === 'ArrowDown') {
                          e.preventDefault();
                          const next = e.currentTarget.nextElementSibling as HTMLElement;
                          if (next) next.focus();
                        }
                        if (e.key === 'ArrowUp') {
                          e.preventDefault();
                          const prev = e.currentTarget.previousElementSibling as HTMLElement;
                          if (prev && prev.getAttribute('role') === 'option') {
                            prev.focus();
                          } else {
                            dropdownRef.current?.querySelector('input')?.focus();
                          }
                        }
                        if (e.key === 'Escape') {
                          setIsOpen(false);
                        }
                      }}
                    >
                      <div className={`flex items-center justify-center h-4 w-4 rounded border shrink-0 ${isSelected ? 'bg-primary border-primary' : 'border-line'}`}>
                        {isSelected && <Check className="h-3 w-3 text-white" />}
                      </div>
                      {opt.icon && <span className="shrink-0 text-secondary flex items-center">{opt.icon}</span>}
                      {opt.image && <div className={`h-7 w-7 shrink-0 rounded-full flex items-center justify-center text-micro font-semibold ${opt.colorClass || 'bg-subtle text-primary border border-border'}`}>{opt.image}</div>}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-body">{opt.label}</span>
                        {opt.sublabel && <span className="block truncate text-xs text-secondary">{opt.sublabel}</span>}
                      </span>
                      {opt.capacity !== undefined && (
                        <span className="flex items-center gap-1.5 shrink-0 ml-2" title={`Capacity: ${opt.capacity}%`}>
                          <span className={`h-1.5 w-1.5 rounded-full ${opt.isOverloaded || opt.capacity > 80 ? 'bg-danger' : opt.capacity > 50 ? 'bg-warning' : 'bg-success'}`} />
                          <span className="text-xs font-medium text-secondary">{opt.capacity}%</span>
                        </span>
                      )}
                    </div>
                  );
                })}
              </>
            )}
          </div>,
          document.body
        )
      )}
    </div>
  );
}
