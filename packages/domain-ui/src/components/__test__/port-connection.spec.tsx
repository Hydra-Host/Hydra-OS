// Proves the shared Cable and Far end cells of both apps, with stub chips that link to `/<kind>/<id>`.
import type { ConnectedEndpoint, ConnectedPdu, Connection, DcimCableTerminationType } from '@repo/api-client';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PortCableCell, PortFarEndCell, type PortConnectionLinks } from '../port-connection';

const links: PortConnectionLinks<ConnectedEndpoint> = {
  EntityChip: ({ kind, id, label }) => <a href={`/${kind}/${id}`}>{label}</a>,
  EndOwnerChip: ({ end }) => <a href={`/owner/${end.device?.id}`}>{end.device?.name}</a>,
};

const cable = { id: 'abcdef12-0000-4000-8000-000000000001', label: 'C-0042', status: 'CONNECTED' as const };

function connection(over: Partial<ConnectedEndpoint> = {}, label: string | null = cable.label): Connection {
  const labelled = { ...cable, label };
  return {
    cable: labelled,
    connectedEndpoint: {
      cable: labelled,
      port: { id: 'if-2', name: 'swp12', type: 'INTERFACE' },
      device: { id: 'd-2', name: 'leaf-01', role: 'Switch' },
      circuit: null,
      ...over,
    },
    pathStatus: 'complete',
    occupied: true,
  };
}

const notCabled: Connection = { cable: null, connectedEndpoint: null, pathStatus: 'notCabled', occupied: false };

const hrefOf = (text: string) => screen.getByText(text).closest('a')?.getAttribute('href');

describe('PortCableCell', () => {
  it('links the cable by its label', () => {
    render(<PortCableCell connection={connection()} links={links} />);

    expect(hrefOf('C-0042')).toBe(`/cable/${cable.id}`);
  });

  it('labels an unlabelled cable by its short id', () => {
    render(<PortCableCell connection={connection({}, null)} links={links} />);

    expect(hrefOf('#abcdef12')).toBe(`/cable/${cable.id}`);
  });

  it('renders the dash for an uncabled port', () => {
    render(<PortCableCell connection={notCabled} links={links} />);

    expect(screen.getByText('—')).toHaveClass('text-text-muted');
  });
});

describe('PortFarEndCell', () => {
  it('shows the far owner then the far port, and not the cable', () => {
    render(<PortFarEndCell connection={connection()} links={links} />);

    expect(hrefOf('leaf-01')).toBe('/owner/d-2');
    expect(hrefOf('swp12')).toBe('/interface/if-2');
    expect(screen.queryByText('C-0042')).toBeNull();
  });

  it.each<[DcimCableTerminationType, string]>([
    ['INTERFACE', 'interface'],
    ['CONSOLE_PORT', 'consolePort'],
    ['CONSOLE_SERVER_PORT', 'consoleServerPort'],
    ['POWER_PORT', 'powerPort'],
    ['POWER_OUTLET', 'powerOutlet'],
    ['FRONT_PORT', 'frontPort'],
    ['REAR_PORT', 'rearPort'],
    ['CIRCUIT_TERMINATION', 'circuitTermination'],
  ])('links a far %s port as a %s chip', (type, kind) => {
    render(<PortFarEndCell connection={connection({ port: { id: 'p-1', name: 'far', type } })} links={links} />);

    expect(hrefOf('far')).toBe(`/${kind}/p-1`);
  });

  it('renders the dash for an uncabled port', () => {
    render(<PortFarEndCell connection={notCabled} links={links} />);

    expect(screen.getByText('—')).toHaveClass('text-text-muted');
  });
});

describe('PortFarEndCell on a PDU outlet', () => {
  const ip = { id: 'ip-1', address: '10.4.0.17/16' };
  const toPdu = (pdu: ConnectedPdu) =>
    connection({
      port: { id: 'o-1', name: 'Outlet-1', type: 'POWER_OUTLET' },
      device: { id: 'pdu-1', name: 'sim-pdu-1', role: 'PDU' },
      pdu,
    });

  it('links a switchable PDU to its web UI on its address, in a new tab', () => {
    render(<PortFarEndCell connection={toPdu({ switchable: true, primaryIp4: ip })} links={links} />);

    const link = screen.getByText('PDU UI').closest('a');
    expect(link).toHaveAttribute('href', 'https://10.4.0.17');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByText('Switchable')).toBeInTheDocument();
    expect(hrefOf('Outlet-1')).toBe('/powerOutlet/o-1');
  });

  it('does not let the link click reach the row', () => {
    const onRowClick = vi.fn();
    render(
      <div onClick={onRowClick}>
        <PortFarEndCell connection={toPdu({ switchable: true, primaryIp4: ip })} links={links} />
      </div>,
    );

    fireEvent.click(screen.getByText('PDU UI'));

    expect(onRowClick).not.toHaveBeenCalled();
  });

  it('marks a non-switchable PDU without a link', () => {
    render(<PortFarEndCell connection={toPdu({ switchable: false, primaryIp4: ip })} links={links} />);

    expect(screen.getByText('Not switchable')).toBeInTheDocument();
    expect(screen.queryByText('PDU UI')).toBeNull();
  });

  it('marks nothing for a PDU that is unknown', () => {
    render(<PortFarEndCell connection={toPdu({ switchable: null, primaryIp4: ip })} links={links} />);

    expect(screen.getByText('Outlet-1')).toBeInTheDocument();
    expect(screen.queryByText('PDU UI')).toBeNull();
    expect(screen.queryByText(/switchable/i)).toBeNull();
  });

  it('marks a switchable PDU without a primary IPv4 but gives no link', () => {
    render(<PortFarEndCell connection={toPdu({ switchable: true, primaryIp4: null })} links={links} />);

    expect(screen.getByText('Switchable')).toBeInTheDocument();
    expect(screen.queryByText('PDU UI')).toBeNull();
  });

  it('renders a far end that is not a PDU without the badge wrapper', () => {
    const { container } = render(<PortFarEndCell connection={connection()} links={links} />);

    expect(screen.queryByText(/switchable/i)).toBeNull();
    expect(container.querySelector('a[target="_blank"]')).toBeNull();
    expect(container.innerHTML).not.toContain('flex-wrap');
  });
});
